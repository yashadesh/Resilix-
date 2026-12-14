import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import type { EventRepository } from '../../../packages/db/src/index.ts';
import {
  calculateExponentialBackoffWithJitter,
  evaluateAndHealPayload,
  extractTraceContext,
  generateUuidV7,
  initTelemetry,
  TERMINAL_EVENT_STATUSES,
  withSpan,
  type BackoffOptions,
  type FailureCategory,
  type IngestionQueueJobData,
} from '../../../packages/shared/src/index.ts';

export interface WorkerProcessorDependencies {
  repository: EventRepository;
  logger: Logger;
  workerId: string;
  backoffOptions?: BackoffOptions;
  /**
   * Optional downstream persistence/delivery hook (for transient outage simulation or ERP delivery).
   * Throwing an Error from this hook triggers bounded HEALING retries with full-jitter backoff.
   */
  deliverDownstream?: (
    payload: Record<string, unknown>,
    attemptNumber: number
  ) => Promise<void>;
}

export interface ProcessEventOutcome {
  eventId: string;
  finalStatus: 'SUCCEEDED' | 'QUARANTINED' | 'DLQ_EXHAUSTED' | 'RETRY_SCHEDULED' | 'SKIPPED_TERMINAL';
  retried: boolean;
  attemptCount: number;
  healed: boolean;
  nextRetryDelayMs?: number;
  repairsApplied: string[];
  traceId?: string;
}

/**
 * Deterministic Self-Healing & Validation Pipeline executed by BullMQ worker consumers.
 *
 * Distributed Tracing:
 * Extracts W3C `traceparent` / `tracestate` context from `jobData.traceContext` so
 * worker validation, healing, and PostgreSQL commit spans join the exact same trace
 * originated by the Fastify HTTP ingest request.
 */
export async function processIngestionEvent(
  jobData: IngestionQueueJobData,
  deps: WorkerProcessorDependencies
): Promise<ProcessEventOutcome> {
  const { tracer } = initTelemetry('resilix-worker');
  const { repository, logger, workerId } = deps;
  const parentContext = extractTraceContext(jobData.traceContext);

  return withSpan(
    tracer,
    'worker.process_ingestion_event',
    {
      'resilix.service': 'resilix-worker',
      'resilix.event_id': jobData.eventId,
      'resilix.idempotency_key': jobData.idempotencyKey,
      'resilix.worker_id': workerId,
    },
    async (span) => {
      const activeTraceId = span.spanContext().traceId;
      const event = await repository.findById(jobData.eventId);
      if (!event) {
        throw new UnrecoverableError(
          `Ingestion event ${jobData.eventId} does not exist in PostgreSQL.`
        );
      }

      // Idempotent guard under at-least-once BullMQ redelivery
      if (TERMINAL_EVENT_STATUSES.has(event.status)) {
        logger.info(
          { event_id: event.id, status: event.status, trace_id: activeTraceId },
          'Skipping already-terminal event on redelivery'
        );
        return {
          eventId: event.id,
          finalStatus: 'SKIPPED_TERMINAL',
          retried: false,
          attemptCount: event.attemptCount,
          healed: false,
          repairsApplied: [],
          traceId: activeTraceId,
        };
      }

      // Stage 1: VALIDATING
      const validateStart = Date.now();
      const rawFileMeta = event.sanitizedPayload['_file_meta'];
      const fileMetaObj =
        rawFileMeta && typeof rawFileMeta === 'object' && !Array.isArray(rawFileMeta)
          ? (rawFileMeta as Record<string, unknown>)
          : null;
      if (fileMetaObj && typeof fileMetaObj['format'] === 'string') {
        span.setAttribute('resilix.file_format', fileMetaObj['format']);
      }

      let current = await repository.transitionEventState({
        eventId: event.id,
        fromState: event.status,
        toState: 'VALIDATING',
        workerId,
        latencyMs: 1,
        metadata: {
          attempt_number: event.attemptCount + 1,
          max_attempts: event.maxAttempts,
          trace_id: activeTraceId,
          ...(fileMetaObj
            ? {
                file_format: fileMetaObj['format'],
                filename: fileMetaObj['filename'],
              }
            : {}),
        },
      });

      const initialEvaluation = await withSpan(
        tracer,
        'worker.validate_and_heal',
        {
          'resilix.service': 'resilix-worker',
          'resilix.event_id': current.id,
          'resilix.stage': 'initial_validation',
        },
        async (validateSpan) => {
          const evalResult = evaluateAndHealPayload(current.sanitizedPayload, {
            applyRepairs: false,
          });
          validateSpan.setAttribute('resilix.classification', evalResult.classification);
          validateSpan.setAttribute('resilix.issue_count', evalResult.issues.length);
          return evalResult;
        }
      );

      // Permanent Failure Branch — NEVER retry automatically
      if (initialEvaluation.classification === 'PERMANENT') {
        const primaryIssue = initialEvaluation.issues[0]!;
        const isSecurity = primaryIssue.code.startsWith('SECURITY_');
        const failureCategory: FailureCategory = isSecurity
          ? 'SECURITY_QUARANTINE'
          : 'PERMANENT_VALIDATION';

        const bypassReason =
          'Automatic retries bypassed: classified as PERMANENT failure (deterministic validation/security rule).';

        await withSpan(
          tracer,
          'postgres.commit_transition',
          {
            'resilix.service': 'resilix-worker',
            'resilix.event_id': current.id,
            'resilix.target_state': 'QUARANTINED',
          },
          async () => {
            current = await repository.transitionEventState({
              eventId: current.id,
              fromState: 'VALIDATING',
              toState: 'QUARANTINED',
              workerId,
              latencyMs: Date.now() - validateStart,
              lastErrorCode: primaryIssue.code,
              lastErrorReason: primaryIssue.reason,
              metadata: {
                classification: 'PERMANENT',
                retries_bypassed: true,
                bypass_reason: bypassReason,
                issues: initialEvaluation.issues,
                trace_id: activeTraceId,
              },
            });

            await repository.recordDeadLetter({
              id: generateUuidV7(),
              eventId: current.id,
              failureCategory,
              diagnosticReport: {
                classification: 'PERMANENT',
                retries_bypassed: true,
                bypass_reason: bypassReason,
                attempt_count: current.attemptCount,
                issues: initialEvaluation.issues,
                trace_id: activeTraceId,
              },
            });
          }
        );

        logger.warn(
          {
            event_id: current.id,
            error_code: primaryIssue.code,
            failure_category: failureCategory,
            trace_id: activeTraceId,
          },
          'Permanent failure quarantined immediately without retries'
        );

        span.setAttribute('resilix.outcome', 'QUARANTINED');
        return {
          eventId: current.id,
          finalStatus: 'QUARANTINED',
          retried: false,
          attemptCount: current.attemptCount,
          healed: false,
          repairsApplied: [],
          traceId: activeTraceId,
        };
      }

      // Stage 2: PROCESSING (or HEALING if recoverable anomalies were detected)
      const processStart = Date.now();
      let workingPayload = current.sanitizedPayload;
      let repairsApplied: string[] = [];
      let healed = false;

      if (initialEvaluation.classification === 'TRANSIENT') {
        const nextAttempt = current.attemptCount + 1;
        const healStart = Date.now();

        current = await repository.transitionEventState({
          eventId: current.id,
          fromState: 'VALIDATING',
          toState: 'HEALING',
          workerId,
          latencyMs: Date.now() - validateStart,
          attemptCount: nextAttempt,
          lastErrorCode: initialEvaluation.issues[0]?.code ?? 'RECOVERABLE_DRIFT',
          lastErrorReason: initialEvaluation.issues.map((i) => i.reason).join('; '),
          metadata: {
            classification: 'TRANSIENT',
            healing_attempt: nextAttempt,
            detected_issues: initialEvaluation.issues,
            trace_id: activeTraceId,
          },
        });

        const healedEval = await withSpan(
          tracer,
          'worker.deterministic_repair',
          {
            'resilix.service': 'resilix-worker',
            'resilix.event_id': current.id,
            'resilix.attempt': nextAttempt,
          },
          async (healSpan) => {
            const repaired = evaluateAndHealPayload(workingPayload, { applyRepairs: true });
            healSpan.setAttribute('resilix.repairs_count', repaired.repairsApplied.length);
            return repaired;
          }
        );

        if (healedEval.valid) {
          workingPayload = healedEval.normalizedPayload;
          repairsApplied = healedEval.repairsApplied;
          healed = true;

          current = await repository.transitionEventState({
            eventId: current.id,
            fromState: 'HEALING',
            toState: 'PROCESSING',
            workerId,
            latencyMs: Date.now() - healStart,
            sanitizedPayload: workingPayload,
            lastErrorCode: null,
            lastErrorReason: null,
            metadata: {
              healing_succeeded: true,
              repairs_applied: repairsApplied,
              trace_id: activeTraceId,
            },
          });
        } else {
          return handleRetryableFailure({
            repository,
            logger,
            workerId,
            eventId: current.id,
            fromState: 'HEALING',
            attemptCount: nextAttempt,
            maxAttempts: current.maxAttempts,
            errorCode: healedEval.issues[0]?.code ?? 'HEALING_FAILED',
            errorReason: healedEval.issues.map((i) => i.reason).join('; '),
            latencyMs: Date.now() - healStart,
            diagnosticDetails: { issues: healedEval.issues },
            backoffOptions: deps.backoffOptions,
            traceId: activeTraceId,
          });
        }
      } else {
        current = await repository.transitionEventState({
          eventId: current.id,
          fromState: 'VALIDATING',
          toState: 'PROCESSING',
          workerId,
          latencyMs: Date.now() - validateStart,
          metadata: { validation_passed: true, trace_id: activeTraceId },
        });
      }

      // Stage 3: Downstream execution (supports transient downstream outage retries)
      try {
        const simulatedFailures =
          typeof workingPayload['simulate_transient_failures'] === 'number'
            ? workingPayload['simulate_transient_failures']
            : 0;

        if (simulatedFailures > current.attemptCount) {
          throw new Error(
            `Simulated downstream timeout (failure ${current.attemptCount + 1} of ${simulatedFailures})`
          );
        }

        if (deps.deliverDownstream) {
          await deps.deliverDownstream(workingPayload, current.attemptCount + 1);
        }

        await withSpan(
          tracer,
          'postgres.commit_transition',
          {
            'resilix.service': 'resilix-worker',
            'resilix.event_id': current.id,
            'resilix.target_state': 'SUCCEEDED',
            'resilix.healed': healed,
          },
          async () => {
            current = await repository.transitionEventState({
              eventId: current.id,
              fromState: 'PROCESSING',
              toState: 'SUCCEEDED',
              workerId,
              latencyMs: Math.max(1, Date.now() - processStart),
              sanitizedPayload: workingPayload,
              lastErrorCode: null,
              lastErrorReason: null,
              metadata: {
                healed,
                repairs_applied: repairsApplied,
                trace_id: activeTraceId,
              },
            });
          }
        );

        logger.info(
          {
            event_id: current.id,
            healed,
            attempt_count: current.attemptCount,
            trace_id: activeTraceId,
          },
          'Ingestion event processed and committed as SUCCEEDED'
        );

        span.setAttribute('resilix.outcome', 'SUCCEEDED');
        return {
          eventId: current.id,
          finalStatus: 'SUCCEEDED',
          retried: current.attemptCount > 0,
          attemptCount: current.attemptCount,
          healed,
          repairsApplied,
          traceId: activeTraceId,
        };
      } catch (downstreamError) {
        const nextAttempt = current.attemptCount + 1;
        const reason =
          downstreamError instanceof Error
            ? downstreamError.message
            : 'Transient downstream failure';

        return handleRetryableFailure({
          repository,
          logger,
          workerId,
          eventId: current.id,
          fromState: 'PROCESSING',
          attemptCount: nextAttempt,
          maxAttempts: current.maxAttempts,
          errorCode: 'TRANSIENT_DOWNSTREAM_TIMEOUT',
          errorReason: reason,
          latencyMs: Math.max(1, Date.now() - processStart),
          diagnosticDetails: {
            downstream_error: reason,
            healed_before_failure: healed,
            repairs_applied: repairsApplied,
          },
          backoffOptions: deps.backoffOptions,
          traceId: activeTraceId,
        });
      }
    },
    parentContext
  );
}

async function handleRetryableFailure(params: {
  repository: EventRepository;
  logger: Logger;
  workerId: string;
  eventId: string;
  fromState: 'HEALING' | 'PROCESSING';
  attemptCount: number;
  maxAttempts: number;
  errorCode: string;
  errorReason: string;
  latencyMs: number;
  diagnosticDetails: Record<string, unknown>;
  backoffOptions?: BackoffOptions;
  traceId: string;
}): Promise<ProcessEventOutcome> {
  const {
    repository,
    logger,
    workerId,
    eventId,
    fromState,
    attemptCount,
    maxAttempts,
    errorCode,
    errorReason,
    latencyMs,
    diagnosticDetails,
    backoffOptions,
    traceId,
  } = params;

  const { tracer } = initTelemetry('resilix-worker');

  if (attemptCount < maxAttempts) {
    const backoff = calculateExponentialBackoffWithJitter(attemptCount, backoffOptions);

    await withSpan(
      tracer,
      'postgres.commit_transition',
      {
        'resilix.service': 'resilix-worker',
        'resilix.event_id': eventId,
        'resilix.target_state': 'HEALING',
        'resilix.attempt': attemptCount,
      },
      async () => {
        await repository.transitionEventState({
          eventId,
          fromState,
          toState: 'HEALING',
          workerId,
          latencyMs,
          attemptCount,
          lastErrorCode: errorCode,
          lastErrorReason: errorReason,
          metadata: {
            classification: 'TRANSIENT',
            retry_scheduled: true,
            attempt: attemptCount,
            max_attempts: maxAttempts,
            next_retry_delay_ms: backoff.delayMs,
            exponential_cap_ms: backoff.exponentialCapMs,
            trace_id: traceId,
            ...diagnosticDetails,
          },
        });
      }
    );

    logger.warn(
      {
        event_id: eventId,
        attempt: attemptCount,
        max_attempts: maxAttempts,
        next_retry_delay_ms: backoff.delayMs,
        error_code: errorCode,
        trace_id: traceId,
      },
      'Transient failure recorded in HEALING state — retry scheduled with full-jitter backoff'
    );

    return {
      eventId,
      finalStatus: 'RETRY_SCHEDULED',
      retried: true,
      attemptCount,
      healed: false,
      nextRetryDelayMs: backoff.delayMs,
      repairsApplied: [],
      traceId,
    };
  }

  // Max attempts exhausted -> DLQ_EXHAUSTED
  await withSpan(
    tracer,
    'postgres.commit_transition',
    {
      'resilix.service': 'resilix-worker',
      'resilix.event_id': eventId,
      'resilix.target_state': 'DLQ_EXHAUSTED',
      'resilix.attempt': attemptCount,
    },
    async () => {
      await repository.transitionEventState({
        eventId,
        fromState,
        toState: 'DLQ_EXHAUSTED',
        workerId,
        latencyMs,
        attemptCount,
        lastErrorCode: errorCode,
        lastErrorReason: errorReason,
        metadata: {
          classification: 'TRANSIENT',
          exhausted: true,
          attempt_count: attemptCount,
          max_attempts: maxAttempts,
          trace_id: traceId,
          ...diagnosticDetails,
        },
      });

      await repository.recordDeadLetter({
        id: generateUuidV7(),
        eventId,
        failureCategory: 'DLQ_EXHAUSTED',
        diagnosticReport: {
          classification: 'TRANSIENT',
          exhausted: true,
          attempt_count: attemptCount,
          max_attempts: maxAttempts,
          last_error_code: errorCode,
          last_error_reason: errorReason,
          trace_id: traceId,
          ...diagnosticDetails,
        },
      });
    }
  );

  logger.error(
    { event_id: eventId, attempt_count: attemptCount, error_code: errorCode, trace_id: traceId },
    'Retry budget exhausted — routed event to DLQ_EXHAUSTED'
  );

  return {
    eventId,
    finalStatus: 'DLQ_EXHAUSTED',
    retried: true,
    attemptCount,
    healed: false,
    repairsApplied: [],
    traceId,
  };
}
