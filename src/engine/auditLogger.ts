import type { AuditEvent, JobStatus, ModelTier, ValidationError } from '../types/ingestion';

export interface CreateAuditEventInput {
  fromStatus: JobStatus | null;
  toStatus: JobStatus;
  latencyMs: number;
  modelTier: ModelTier;
  modelName: string;
  costUsd: number;
  message: string;
  validationErrors?: ValidationError[];
}

/**
 * Produces a deeply frozen, immutable AuditEvent record.
 */
export function createAuditEvent(input: CreateAuditEventInput): AuditEvent {
  const frozenErrors = Object.freeze(
    (input.validationErrors ?? []).map((err) => Object.freeze({ ...err }))
  );

  return Object.freeze({
    id: `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    modelTier: input.modelTier,
    modelName: input.modelName,
    costUsd: input.costUsd,
    message: input.message,
    validationErrors: frozenErrors,
  });
}

/**
 * Returns a new frozen audit log array without mutating prior records.
 */
export function appendAuditEvent(
  existingLog: readonly AuditEvent[],
  event: AuditEvent
): readonly AuditEvent[] {
  return Object.freeze([...existingLog, event]);
}
