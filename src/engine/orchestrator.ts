import {
  ALLOWED_TRANSITIONS,
  type ExtractedDocument,
  type IngestionJob,
  type JobStatus,
  type ModelTier,
  type ValidationError,
} from '../types/ingestion';
import { appendAuditEvent, createAuditEvent } from './auditLogger';
import { computeSha256 } from './hash';
import { SanitizerEngine } from './sanitizer';
import type { SampleScenario } from './scenarios';
import { ValidatorEngine } from './validator';

export const COST_RATES = {
  TIER1_USD: 0.00035,
  TIER2_USD: 0.0042,
} as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function generateJobId(): string {
  const num = Math.floor(1000 + Math.random() * 9000);
  const suffix = Math.random().toString(36).slice(2, 5).toUpperCase();
  return `VF-${num}-${suffix}`;
}

export function assertValidTransition(from: JobStatus, to: JobStatus): void {
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new Error(`Invalid IngestionJob state transition: ${from} -> ${to}`);
  }
}

function transitionJob(
  job: IngestionJob,
  toStatus: JobStatus,
  meta: {
    latencyMs: number;
    modelTier: ModelTier;
    modelName: string;
    costUsd: number;
    message: string;
    validationErrors?: ValidationError[];
  },
  patch?: Partial<IngestionJob>
): IngestionJob {
  assertValidTransition(job.status, toStatus);
  const event = createAuditEvent({
    fromStatus: job.status,
    toStatus,
    latencyMs: meta.latencyMs,
    modelTier: meta.modelTier,
    modelName: meta.modelName,
    costUsd: meta.costUsd,
    message: meta.message,
    validationErrors: meta.validationErrors,
  });

  const nextJob: IngestionJob = {
    ...job,
    ...patch,
    status: toStatus,
    totalLatencyMs: job.totalLatencyMs + event.latencyMs,
    totalCostUsd: Number((job.totalCostUsd + event.costUsd).toFixed(6)),
    updatedAt: event.timestamp,
    auditLog: appendAuditEvent(job.auditLog, event),
  };

  return nextJob;
}

export interface LiveIngestPayload {
  fileName: string;
  fileSizeBytes: number;
  mimeType: string;
  rawText?: string;
  fileBase64?: string;
}

export type JobUpdateCallback = (job: IngestionJob) => void;

/**
 * Orchestrates deterministic state transitions, SHA-256 idempotency,
 * security sanitization, Tier-1 extraction, deterministic validation,
 * Tier-2 self-healing retries, and DLQ escalation.
 */
export const IngestionOrchestrator = {
  async runScenario(
    scenario: SampleScenario,
    existingJobs: IngestionJob[],
    onUpdate: JobUpdateCallback,
    fastMode = false
  ): Promise<IngestionJob> {
    const stepDelay = (ms: number) => (fastMode ? Promise.resolve() : sleep(ms));
    const sha256Hash = await computeSha256(scenario.rawText);
    const now = new Date().toISOString();

    let job: IngestionJob = {
      id: generateJobId(),
      fileName: scenario.fileName,
      fileSizeBytes: scenario.fileSizeBytes,
      mimeType: scenario.mimeType,
      sha256Hash,
      isDuplicateHit: false,
      sourceMode: 'SCENARIO',
      scenarioId: scenario.id,
      status: 'QUEUED',
      rawText: scenario.rawText,
      extractedDocument: null,
      attempts: [],
      validationResult: null,
      sanitizationResult: null,
      retryCount: 0,
      totalLatencyMs: 0,
      totalCostUsd: 0,
      baselineTier2CostUsd: COST_RATES.TIER2_USD,
      createdAt: now,
      updatedAt: now,
      auditLog: Object.freeze([
        createAuditEvent({
          fromStatus: null,
          toStatus: 'QUEUED',
          latencyMs: 6,
          modelTier: 'NONE',
          modelName: 'ingest-gateway',
          costUsd: 0,
          message: `Job enqueued (${scenario.fileName}). SHA-256 digest computed: ${sha256Hash.slice(0, 12)}…`,
        }),
      ]),
    };

    onUpdate(job);
    await stepDelay(280);

    // SHA-256 Idempotency Gate: check if an already VERIFIED job has the identical content digest
    const priorVerified = existingJobs.find(
      (j) => j.sha256Hash === sha256Hash && j.status === 'VERIFIED' && j.extractedDocument
    );
    if (priorVerified && priorVerified.extractedDocument) {
      job = transitionJob(
        job,
        'VERIFIED',
        {
          latencyMs: 11,
          modelTier: 'DETERMINISTIC_RULES',
          modelName: 'sha256-idempotency-cache',
          costUsd: 0,
          message: `SHA-256 idempotency hit matching verified job ${priorVerified.id}. Returned cached artifact with zero LLM spend.`,
        },
        {
          isDuplicateHit: true,
          duplicateOfJobId: priorVerified.id,
          extractedDocument: priorVerified.extractedDocument,
          validationResult: priorVerified.validationResult,
          sanitizationResult: priorVerified.sanitizationResult,
        }
      );
      onUpdate(job);
      return job;
    }

    // 1. SANITIZING
    const sanitizeRes = SanitizerEngine.inspect(scenario.rawText);
    job = transitionJob(
      job,
      'SANITIZING',
      {
        latencyMs: 38 + sanitizeRes.latencyMs,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'sanitizer-firewall-v1',
        costUsd: 0,
        message: 'Running deterministic prompt-injection & payload integrity inspection.',
      },
      { sanitizationResult: sanitizeRes }
    );
    onUpdate(job);
    await stepDelay(380);

    if (!sanitizeRes.safe) {
      job = transitionJob(job, 'QUARANTINED', {
        latencyMs: 14,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'sanitizer-firewall-v1',
        costUsd: 0,
        message: `SECURITY QUARANTINE [${sanitizeRes.threatType}]: ${sanitizeRes.details} Matched pattern "${sanitizeRes.matchedPattern}".`,
      });
      onUpdate(job);
      return job;
    }

    // 2. EXTRACTING_TIER1
    const tier1Latency = 340 + Math.floor(Math.random() * 140);
    job = transitionJob(job, 'EXTRACTING_TIER1', {
      latencyMs: tier1Latency,
      modelTier: 'TIER1_FLASH_LITE',
      modelName: 'gemini-3.5-flash-lite',
      costUsd: COST_RATES.TIER1_USD,
      message: 'Tier-1 low-latency extraction dispatched to gemini-3.5-flash-lite.',
    });
    onUpdate(job);
    await stepDelay(520);

    // 3. VERIFYING (Pass 1)
    let currentDoc = scenario.tier1Extraction;
    let validation = ValidatorEngine.validate(currentDoc, scenario.rawText);
    job = transitionJob(
      job,
      'VERIFYING',
      {
        latencyMs: 12,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'validator-engine-symbolic',
        costUsd: 0,
        message: validation.passed
          ? 'All 4 deterministic invariants passed on Tier-1 extraction.'
          : `Deterministic ValidatorEngine detected ${validation.errors.length} violation(s). Escalating to Tier-2 self-healing.`,
        validationErrors: validation.errors,
      },
      {
        extractedDocument: currentDoc,
        validationResult: validation,
        attempts: [
          {
            attempt: 1,
            stage: 'EXTRACTING_TIER1',
            modelTier: 'TIER1_FLASH_LITE',
            modelName: 'gemini-3.5-flash-lite',
            document: currentDoc,
            validation,
            latencyMs: tier1Latency,
            costUsd: COST_RATES.TIER1_USD,
            timestamp: new Date().toISOString(),
          },
        ],
      }
    );
    onUpdate(job);
    await stepDelay(420);

    if (validation.passed) {
      job = transitionJob(job, 'VERIFIED', {
        latencyMs: 8,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'validator-engine-symbolic',
        costUsd: 0,
        message: 'Document promoted to VERIFIED ledger via Tier-1 fast path.',
      });
      onUpdate(job);
      return job;
    }

    // 4. HEALING_RETRY_1
    const retry1Latency = 780 + Math.floor(Math.random() * 220);
    job = transitionJob(
      job,
      'HEALING_RETRY_1',
      {
        latencyMs: retry1Latency,
        modelTier: 'TIER2_HYDROGEN_REASONING',
        modelName: 'gemini-4-hydrogen (thinking:high)',
        costUsd: COST_RATES.TIER2_USD,
        message: `Dispatching ${validation.errors.length} symbolic error constraint(s) to Tier-2 reasoning model (Retry 1/2).`,
        validationErrors: validation.errors,
      },
      { retryCount: 1 }
    );
    onUpdate(job);
    await stepDelay(620);

    currentDoc = scenario.retry1Extraction ?? currentDoc;
    validation = ValidatorEngine.validate(currentDoc, scenario.rawText);

    job = transitionJob(
      job,
      'VERIFYING',
      {
        latencyMs: 11,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'validator-engine-symbolic',
        costUsd: 0,
        message: validation.passed
          ? 'Self-healing Retry 1 converged — all deterministic checks now pass.'
          : `Retry 1 still failed ${validation.errors.length} invariant(s). Escalating to Retry 2/2.`,
        validationErrors: validation.errors,
      },
      {
        extractedDocument: currentDoc,
        validationResult: validation,
        attempts: [
          ...job.attempts,
          {
            attempt: 2,
            stage: 'HEALING_RETRY_1',
            modelTier: 'TIER2_HYDROGEN_REASONING',
            modelName: 'gemini-4-hydrogen (thinking:high)',
            document: currentDoc,
            validation,
            latencyMs: retry1Latency,
            costUsd: COST_RATES.TIER2_USD,
            timestamp: new Date().toISOString(),
          },
        ],
      }
    );
    onUpdate(job);
    await stepDelay(420);

    if (validation.passed) {
      job = transitionJob(job, 'VERIFIED', {
        latencyMs: 7,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'validator-engine-symbolic',
        costUsd: 0,
        message: 'Self-healed document promoted to VERIFIED after Retry 1.',
      });
      onUpdate(job);
      return job;
    }

    // 5. HEALING_RETRY_2
    const retry2Latency = 910 + Math.floor(Math.random() * 240);
    job = transitionJob(
      job,
      'HEALING_RETRY_2',
      {
        latencyMs: retry2Latency,
        modelTier: 'TIER2_HYDROGEN_REASONING',
        modelName: 'gemini-4-hydrogen (thinking:high)',
        costUsd: COST_RATES.TIER2_USD,
        message: `Final automated repair attempt (Retry 2/2) with strict error diff constraints.`,
        validationErrors: validation.errors,
      },
      { retryCount: 2 }
    );
    onUpdate(job);
    await stepDelay(620);

    currentDoc = scenario.retry2Extraction ?? currentDoc;
    validation = ValidatorEngine.validate(currentDoc, scenario.rawText);

    job = transitionJob(
      job,
      'VERIFYING',
      {
        latencyMs: 12,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'validator-engine-symbolic',
        costUsd: 0,
        message: validation.passed
          ? 'Self-healing Retry 2 converged — all deterministic checks verified.'
          : `Max retries exhausted with ${validation.errors.length} unresolved violation(s). Routing to Dead-Letter Queue.`,
        validationErrors: validation.errors,
      },
      {
        extractedDocument: currentDoc,
        validationResult: validation,
        attempts: [
          ...job.attempts,
          {
            attempt: 3,
            stage: 'HEALING_RETRY_2',
            modelTier: 'TIER2_HYDROGEN_REASONING',
            modelName: 'gemini-4-hydrogen (thinking:high)',
            document: currentDoc,
            validation,
            latencyMs: retry2Latency,
            costUsd: COST_RATES.TIER2_USD,
            timestamp: new Date().toISOString(),
          },
        ],
      }
    );
    onUpdate(job);
    await stepDelay(380);

    if (validation.passed) {
      job = transitionJob(job, 'VERIFIED', {
        latencyMs: 6,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'validator-engine-symbolic',
        costUsd: 0,
        message: 'Self-healed document promoted to VERIFIED after Retry 2.',
      });
    } else {
      job = transitionJob(job, 'DEAD_LETTER_QUEUE', {
        latencyMs: 9,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'dlq-router',
        costUsd: 0,
        message: `Escalated to Dead-Letter Queue for Human-in-the-Loop reconciliation (${validation.errors.length} unresolved error(s)).`,
        validationErrors: validation.errors,
      });
    }

    onUpdate(job);
    return job;
  },

  /**
   * Executes a real uploaded or pasted document through the Express Gemini Tier-1 / Tier-2 API
   * and deterministic ValidatorEngine state machine.
   */
  async runLiveDocument(
    payload: LiveIngestPayload,
    existingJobs: IngestionJob[],
    onUpdate: JobUpdateCallback
  ): Promise<IngestionJob> {
    const hashSource = payload.rawText && payload.rawText.trim().length > 0
      ? payload.rawText
      : `${payload.fileName}:${payload.fileSizeBytes}:${payload.fileBase64?.slice(0, 2048) ?? ''}`;
    const sha256Hash = await computeSha256(hashSource);
    const now = new Date().toISOString();

    let job: IngestionJob = {
      id: generateJobId(),
      fileName: payload.fileName,
      fileSizeBytes: payload.fileSizeBytes,
      mimeType: payload.mimeType,
      sha256Hash,
      isDuplicateHit: false,
      sourceMode: 'LIVE_GEMINI',
      status: 'QUEUED',
      rawText: payload.rawText ?? '',
      extractedDocument: null,
      attempts: [],
      validationResult: null,
      sanitizationResult: null,
      retryCount: 0,
      totalLatencyMs: 0,
      totalCostUsd: 0,
      baselineTier2CostUsd: COST_RATES.TIER2_USD,
      createdAt: now,
      updatedAt: now,
      auditLog: Object.freeze([
        createAuditEvent({
          fromStatus: null,
          toStatus: 'QUEUED',
          latencyMs: 5,
          modelTier: 'NONE',
          modelName: 'ingest-gateway',
          costUsd: 0,
          message: `Live document "${payload.fileName}" queued for Gemini neuro-symbolic pipeline.`,
        }),
      ]),
    };

    onUpdate(job);

    // SHA-256 Idempotency Gate
    const priorVerified = existingJobs.find(
      (j) => j.sha256Hash === sha256Hash && j.status === 'VERIFIED' && j.extractedDocument
    );
    if (priorVerified && priorVerified.extractedDocument) {
      job = transitionJob(
        job,
        'VERIFIED',
        {
          latencyMs: 10,
          modelTier: 'DETERMINISTIC_RULES',
          modelName: 'sha256-idempotency-cache',
          costUsd: 0,
          message: `SHA-256 idempotency hit matching verified job ${priorVerified.id}. Skipped LLM invocation.`,
        },
        {
          isDuplicateHit: true,
          duplicateOfJobId: priorVerified.id,
          rawText: priorVerified.rawText,
          extractedDocument: priorVerified.extractedDocument,
          validationResult: priorVerified.validationResult,
          sanitizationResult: priorVerified.sanitizationResult,
        }
      );
      onUpdate(job);
      return job;
    }

    // 1. SANITIZING (if rawText is present before OCR)
    const preSanitize = SanitizerEngine.inspect(payload.rawText ?? '');
    job = transitionJob(
      job,
      'SANITIZING',
      {
        latencyMs: 18 + preSanitize.latencyMs,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'sanitizer-firewall-v1',
        costUsd: 0,
        message: 'Inspecting document stream for prompt injection and unsafe directives.',
      },
      { sanitizationResult: preSanitize }
    );
    onUpdate(job);

    if (!preSanitize.safe) {
      job = transitionJob(job, 'QUARANTINED', {
        latencyMs: 8,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'sanitizer-firewall-v1',
        costUsd: 0,
        message: `SECURITY QUARANTINE [${preSanitize.threatType}]: ${preSanitize.details} Matched "${preSanitize.matchedPattern}".`,
      });
      onUpdate(job);
      return job;
    }

    // 2. EXTRACTING_TIER1 via Express /api/extract
    job = transitionJob(job, 'EXTRACTING_TIER1', {
      latencyMs: 15,
      modelTier: 'TIER1_FLASH_LITE',
      modelName: 'gemini-3.5-flash-lite',
      costUsd: 0,
      message: 'Dispatching document to server-side Gemini Tier-1 extraction (/api/extract).',
    });
    onUpdate(job);

    let currentDoc: ExtractedDocument;
    let resolvedRawText = payload.rawText ?? '';
    let tier1Latency = 0;
    let tier1Cost: number = COST_RATES.TIER1_USD;

    try {
      const resp = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawText: payload.rawText,
          fileBase64: payload.fileBase64,
          mimeType: payload.mimeType,
          fileName: payload.fileName,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || `Extraction HTTP ${resp.status}`);
      }
      currentDoc = data.extracted as ExtractedDocument;
      resolvedRawText = data.rawText || resolvedRawText;
      tier1Latency = data.latencyMs ?? 450;
      tier1Cost = data.estimatedCostUsd ?? COST_RATES.TIER1_USD;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Tier-1 API request failed.';
      job = transitionJob(
        job,
        'DEAD_LETTER_QUEUE',
        {
          latencyMs: 25,
          modelTier: 'TIER1_FLASH_LITE',
          modelName: 'gemini-3.5-flash-lite',
          costUsd: 0,
          message: `Tier-1 API failure routed to DLQ: ${errMsg}`,
        },
        { errorMessage: errMsg }
      );
      onUpdate(job);
      return job;
    }

    // Post-OCR Sanitization check if text was extracted from image/PDF
    if (!payload.rawText && resolvedRawText) {
      const postSanitize = SanitizerEngine.inspect(resolvedRawText);
      if (!postSanitize.safe) {
        job = {
          ...job,
          rawText: resolvedRawText,
          sanitizationResult: postSanitize,
        };
        // Route directly to DLQ or flag security warning
        job = transitionJob(
          job,
          'DEAD_LETTER_QUEUE',
          {
            latencyMs: postSanitize.latencyMs,
            modelTier: 'DETERMINISTIC_RULES',
            modelName: 'sanitizer-firewall-v1',
            costUsd: tier1Cost,
            message: `Post-OCR threat detected [${postSanitize.threatType}]: ${postSanitize.details}`,
          },
          { errorMessage: postSanitize.details }
        );
        onUpdate(job);
        return job;
      }
    }

    // 3. VERIFYING (Pass 1)
    let validation = ValidatorEngine.validate(currentDoc, resolvedRawText);
    job = transitionJob(
      job,
      'VERIFYING',
      {
        latencyMs: tier1Latency,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'validator-engine-symbolic',
        costUsd: tier1Cost,
        message: validation.passed
          ? 'Tier-1 live extraction passed all 4 deterministic invariants.'
          : `ValidatorEngine caught ${validation.errors.length} error(s) in Tier-1 output. Triggering Tier-2 self-healing.`,
        validationErrors: validation.errors,
      },
      {
        rawText: resolvedRawText,
        extractedDocument: currentDoc,
        validationResult: validation,
        attempts: [
          {
            attempt: 1,
            stage: 'EXTRACTING_TIER1',
            modelTier: 'TIER1_FLASH_LITE',
            modelName: 'gemini-3.5-flash-lite',
            document: currentDoc,
            validation,
            latencyMs: tier1Latency,
            costUsd: tier1Cost,
            timestamp: new Date().toISOString(),
          },
        ],
      }
    );
    onUpdate(job);

    if (validation.passed) {
      job = transitionJob(job, 'VERIFIED', {
        latencyMs: 6,
        modelTier: 'DETERMINISTIC_RULES',
        modelName: 'validator-engine-symbolic',
        costUsd: 0,
        message: 'Live document verified on Tier-1 fast path.',
      });
      onUpdate(job);
      return job;
    }

    // 4 & 5. Self-Healing Loop (Retry 1 and Retry 2 via /api/heal)
    for (const retryAttempt of [1, 2] as const) {
      const retryStage: JobStatus = retryAttempt === 1 ? 'HEALING_RETRY_1' : 'HEALING_RETRY_2';
      job = transitionJob(
        job,
        retryStage,
        {
          latencyMs: 12,
          modelTier: 'TIER2_HYDROGEN_REASONING',
          modelName: 'gemini-4-hydrogen (thinking:high)',
          costUsd: 0,
          message: `Dispatching ${validation.errors.length} deterministic error(s) to Gemini Tier-2 self-healing (Retry ${retryAttempt}/2).`,
          validationErrors: validation.errors,
        },
        { retryCount: retryAttempt }
      );
      onUpdate(job);

      try {
        const healResp = await fetch('/api/heal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rawText: resolvedRawText,
            fileBase64: payload.fileBase64,
            mimeType: payload.mimeType,
            previousDocument: currentDoc,
            validationErrors: validation.errors,
            retryAttempt,
          }),
        });
        const healData = await healResp.json();
        if (!healResp.ok) {
          throw new Error(healData.error || `Healing HTTP ${healResp.status}`);
        }

        currentDoc = healData.extracted as ExtractedDocument;
        const healLatency = healData.latencyMs ?? 900;
        const healCost = healData.estimatedCostUsd ?? COST_RATES.TIER2_USD;
        validation = ValidatorEngine.validate(currentDoc, resolvedRawText);

        job = transitionJob(
          job,
          'VERIFYING',
          {
            latencyMs: healLatency,
            modelTier: 'DETERMINISTIC_RULES',
            modelName: 'validator-engine-symbolic',
            costUsd: healCost,
            message: validation.passed
              ? `Tier-2 Retry ${retryAttempt} healed all discrepancies.`
              : `Tier-2 Retry ${retryAttempt} still has ${validation.errors.length} error(s).`,
            validationErrors: validation.errors,
          },
          {
            extractedDocument: currentDoc,
            validationResult: validation,
            attempts: [
              ...job.attempts,
              {
                attempt: retryAttempt + 1,
                stage: retryStage,
                modelTier: 'TIER2_HYDROGEN_REASONING',
                modelName: 'gemini-4-hydrogen (thinking:high)',
                document: currentDoc,
                validation,
                latencyMs: healLatency,
                costUsd: healCost,
                timestamp: new Date().toISOString(),
              },
            ],
          }
        );
        onUpdate(job);

        if (validation.passed) {
          job = transitionJob(job, 'VERIFIED', {
            latencyMs: 6,
            modelTier: 'DETERMINISTIC_RULES',
            modelName: 'validator-engine-symbolic',
            costUsd: 0,
            message: `Live document self-healed and verified on Retry ${retryAttempt}.`,
          });
          onUpdate(job);
          return job;
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Tier-2 healing API failed.';
        job = transitionJob(
          job,
          'DEAD_LETTER_QUEUE',
          {
            latencyMs: 20,
            modelTier: 'TIER2_HYDROGEN_REASONING',
            modelName: 'gemini-4-hydrogen (thinking:high)',
            costUsd: 0,
            message: `Tier-2 healing failed: ${errMsg}. Escalating to DLQ.`,
          },
          { errorMessage: errMsg }
        );
        onUpdate(job);
        return job;
      }
    }

    // Exhausted both retries -> Dead-Letter Queue
    job = transitionJob(job, 'DEAD_LETTER_QUEUE', {
      latencyMs: 8,
      modelTier: 'DETERMINISTIC_RULES',
      modelName: 'dlq-router',
      costUsd: 0,
      message: `Max self-healing retries exhausted (${validation.errors.length} unresolved violation(s)). Routed to Dead-Letter Queue.`,
      validationErrors: validation.errors,
    });
    onUpdate(job);
    return job;
  },

  /**
   * Human-in-the-Loop resolution for Dead-Letter Queue documents.
   * Re-runs pure deterministic ValidatorEngine before allowing promotion to VERIFIED.
   */
  resolveDeadLetterJob(
    job: IngestionJob,
    repairedDocument: ExtractedDocument,
    reviewerNotes: string
  ): { updatedJob: IngestionJob; validation: ReturnType<typeof ValidatorEngine.validate> } {
    const validation = ValidatorEngine.validate(repairedDocument, job.rawText);

    if (!validation.passed) {
      return {
        updatedJob: {
          ...job,
          extractedDocument: repairedDocument,
          validationResult: validation,
          updatedAt: new Date().toISOString(),
        },
        validation,
      };
    }

    const updatedJob = transitionJob(
      job,
      'VERIFIED',
      {
        latencyMs: 14,
        modelTier: 'HUMAN_REVIEWER',
        modelName: 'hitl-workbench',
        costUsd: 0,
        message: `Human-in-the-Loop reconciliation verified by ValidatorEngine. Notes: ${reviewerNotes || 'Manual arithmetic/grounding correction applied.'}`,
      },
      {
        extractedDocument: repairedDocument,
        validationResult: validation,
        humanResolutionNotes: reviewerNotes || 'Manual arithmetic/grounding correction applied.',
        attempts: [
          ...job.attempts,
          {
            attempt: job.attempts.length + 1,
            stage: 'HUMAN_REVIEW',
            modelTier: 'HUMAN_REVIEWER',
            modelName: 'hitl-workbench',
            document: repairedDocument,
            validation,
            latencyMs: 14,
            costUsd: 0,
            timestamp: new Date().toISOString(),
          },
        ],
      }
    );

    return { updatedJob, validation };
  },

  quarantineDeadLetterJob(job: IngestionJob, reason: string): IngestionJob {
    return transitionJob(
      job,
      'QUARANTINED',
      {
        latencyMs: 6,
        modelTier: 'HUMAN_REVIEWER',
        modelName: 'hitl-workbench',
        costUsd: 0,
        message: `Reviewer quarantined DLQ document. Reason: ${reason || 'Unreconcilable source discrepancy.'}`,
      },
      {
        humanResolutionNotes: reason || 'Unreconcilable source discrepancy.',
      }
    );
  },
};
