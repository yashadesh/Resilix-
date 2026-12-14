import type {
  CachedIdempotencyRecord,
  IdempotencyStore,
} from '../apps/api/src/redis.ts';
import type { IngestionQueueProducer } from '../apps/api/src/queue.ts';
import type {
  ClearAllDataResult,
  DeadLetterEventRow,
  DeadLetterWithEvent,
  EventAuditLogRow,
  EventRepository,
  IngestionEventRow,
  InsertEventIdempotentInput,
  ListEventsParams,
  MetricsSummaryResult,
} from '../packages/db/src/index.ts';
import {
  computePayloadHash,
  generateUuidV7,
  protectRawPayload,
  redactSensitiveFields,
  type EventStatus,
  type IngestionQueueJobData,
} from '../packages/shared/src/index.ts';

/**
 * Deterministic in-memory EventRepository mirroring PostgreSQL unique constraints,
 * transactional audit log writes, dead-letter persistence, DLQ replay, and SQL aggregations.
 */
export class InMemoryEventRepository implements EventRepository {
  public events = new Map<string, IngestionEventRow>();
  public idempotencyIndex = new Map<string, string>();
  public auditLogs: EventAuditLogRow[] = [];
  public deadLetters: DeadLetterEventRow[] = [];

  async insertIdempotentEvent(input: InsertEventIdempotentInput) {
    const existingId = this.idempotencyIndex.get(input.idempotencyKey);
    if (existingId) {
      const existing = this.events.get(existingId)!;
      return { event: existing, created: false };
    }

    const now = new Date();
    const row: IngestionEventRow = {
      id: input.id,
      idempotencyKey: input.idempotencyKey,
      sourceSystem: input.sourceSystem,
      eventType: input.eventType,
      payloadHash: input.payloadHash,
      sanitizedPayload: input.sanitizedPayload,
      rawPayloadEncrypted: input.rawPayloadEncrypted,
      status: 'QUEUED',
      attemptCount: 0,
      maxAttempts: input.maxAttempts,
      traceId: input.traceId ?? null,
      lastErrorCode: null,
      lastErrorReason: null,
      createdAt: now,
      updatedAt: now,
    };

    this.events.set(row.id, row);
    this.idempotencyIndex.set(row.idempotencyKey, row.id);
    this.auditLogs.push({
      id: generateUuidV7(),
      eventId: row.id,
      fromState: null,
      toState: 'QUEUED',
      workerId: input.workerId,
      latencyMs: 0,
      metadata: {
        source_system: input.sourceSystem,
        event_type: input.eventType,
        payload_hash: input.payloadHash,
        initial_payload: input.sanitizedPayload,
      },
      createdAt: now,
    });

    return { event: row, created: true };
  }

  async findByIdempotencyKey(idempotencyKey: string) {
    const id = this.idempotencyIndex.get(idempotencyKey);
    return id ? this.events.get(id) ?? null : null;
  }

  async findById(eventId: string) {
    return this.events.get(eventId) ?? null;
  }

  async getEventWithHistory(eventId: string) {
    const event = this.events.get(eventId);
    if (!event) return null;
    return {
      event,
      auditLogs: this.auditLogs
        .filter((log) => log.eventId === eventId)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
      deadLetterRecords: this.deadLetters.filter((dlq) => dlq.eventId === eventId),
    };
  }

  async listEvents(params: ListEventsParams) {
    let rows = Array.from(this.events.values());
    if (params.status) {
      rows = rows.filter((r) => r.status === params.status);
    }
    if (params.sourceSystem) {
      rows = rows.filter((r) => r.sourceSystem === params.sourceSystem);
    }
    if (params.idempotencyKey) {
      const needle = params.idempotencyKey.toLowerCase();
      rows = rows.filter((r) => r.idempotencyKey.toLowerCase().includes(needle));
    }
    rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const total = rows.length;
    const items = rows.slice(params.offset, params.offset + params.limit);
    return { items, total };
  }

  async transitionEventState(params: {
    eventId: string;
    fromState: EventStatus | null;
    toState: EventStatus;
    workerId: string;
    latencyMs: number;
    attemptCount?: number;
    sanitizedPayload?: Record<string, unknown>;
    lastErrorCode?: string | null;
    lastErrorReason?: string | null;
    metadata?: Record<string, unknown>;
  }) {
    const existing = this.events.get(params.eventId);
    if (!existing) {
      throw new Error(`Event ${params.eventId} not found`);
    }

    const now = new Date();
    const updated: IngestionEventRow = {
      ...existing,
      status: params.toState,
      attemptCount: params.attemptCount ?? existing.attemptCount,
      sanitizedPayload: params.sanitizedPayload ?? existing.sanitizedPayload,
      lastErrorCode:
        params.lastErrorCode !== undefined ? params.lastErrorCode : existing.lastErrorCode,
      lastErrorReason:
        params.lastErrorReason !== undefined ? params.lastErrorReason : existing.lastErrorReason,
      updatedAt: now,
    };

    this.events.set(updated.id, updated);
    this.auditLogs.push({
      id: generateUuidV7(),
      eventId: updated.id,
      fromState: params.fromState,
      toState: params.toState,
      workerId: params.workerId,
      latencyMs: Math.max(0, Math.round(params.latencyMs)),
      metadata: params.metadata ?? {},
      createdAt: now,
    });

    return updated;
  }

  async recordDeadLetter(params: {
    id: string;
    eventId: string;
    failureCategory: string;
    diagnosticReport: Record<string, unknown>;
  }) {
    const row: DeadLetterEventRow = {
      id: params.id,
      eventId: params.eventId,
      failureCategory: params.failureCategory,
      diagnosticReport: params.diagnosticReport,
      replayedAt: null,
      resolvedBy: null,
      createdAt: new Date(),
    };
    this.deadLetters.push(row);
    return row;
  }

  async listDeadLetterEvents(params: {
    includeReplayed: boolean;
    limit: number;
    offset: number;
  }): Promise<{ items: DeadLetterWithEvent[]; total: number }> {
    const filtered = this.deadLetters
      .filter((d) => params.includeReplayed || d.replayedAt === null)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    const mapped: DeadLetterWithEvent[] = [];
    for (const dlq of filtered) {
      const event = this.events.get(dlq.eventId);
      if (event) mapped.push({ dlq, event });
    }

    return {
      items: mapped.slice(params.offset, params.offset + params.limit),
      total: mapped.length,
    };
  }

  async updateDeadLetterPayload(params: {
    dlqId: string;
    payload: Record<string, unknown>;
    workerId: string;
    resolvedBy?: string;
  }): Promise<DeadLetterWithEvent | null> {
    const dlq = this.deadLetters.find((d) => d.id === params.dlqId);
    if (!dlq) return null;
    const event = this.events.get(dlq.eventId);
    if (!event) return null;

    const sanitized = redactSensitiveFields(params.payload);
    const newHash = computePayloadHash(params.payload);
    const encrypted = protectRawPayload(params.payload);
    const now = new Date();

    const updatedEvent: IngestionEventRow = {
      ...event,
      sanitizedPayload: sanitized,
      payloadHash: newHash,
      rawPayloadEncrypted: encrypted,
      updatedAt: now,
    };
    this.events.set(updatedEvent.id, updatedEvent);

    this.auditLogs.push({
      id: generateUuidV7(),
      eventId: updatedEvent.id,
      fromState: updatedEvent.status,
      toState: updatedEvent.status,
      workerId: params.workerId,
      latencyMs: 0,
      metadata: {
        action: 'DLQ_PAYLOAD_EDITED',
        dlq_id: dlq.id,
        resolved_by: params.resolvedBy ?? 'operator-console',
        new_payload_hash: newHash,
      },
      createdAt: now,
    });

    return { dlq, event: updatedEvent };
  }

  async replayDeadLetterEvent(params: {
    dlqId: string;
    workerId: string;
    resolvedBy: string;
    maxAttempts: number;
  }): Promise<DeadLetterWithEvent | null> {
    const dlqIdx = this.deadLetters.findIndex((d) => d.id === params.dlqId);
    if (dlqIdx === -1) return null;
    const dlq = this.deadLetters[dlqIdx]!;
    const event = this.events.get(dlq.eventId);
    if (!event) return null;

    const now = new Date();
    const updatedDlq: DeadLetterEventRow = {
      ...dlq,
      replayedAt: now,
      resolvedBy: params.resolvedBy,
    };
    this.deadLetters[dlqIdx] = updatedDlq;

    const updatedEvent: IngestionEventRow = {
      ...event,
      status: 'QUEUED',
      attemptCount: 0,
      maxAttempts: params.maxAttempts,
      lastErrorCode: null,
      lastErrorReason: null,
      updatedAt: now,
    };
    this.events.set(updatedEvent.id, updatedEvent);

    this.auditLogs.push({
      id: generateUuidV7(),
      eventId: updatedEvent.id,
      fromState: event.status,
      toState: 'QUEUED',
      workerId: params.workerId,
      latencyMs: 0,
      metadata: {
        action: 'DLQ_MANUAL_REPLAY',
        dlq_id: dlq.id,
        resolved_by: params.resolvedBy,
        reset_max_attempts: params.maxAttempts,
      },
      createdAt: now,
    });

    return { dlq: updatedDlq, event: updatedEvent };
  }

  async getMetricsSummary(): Promise<MetricsSummaryResult> {
    const all = Array.from(this.events.values());
    const statusCounts: Record<EventStatus, number> = {
      QUEUED: 0,
      VALIDATING: 0,
      PROCESSING: 0,
      HEALING: 0,
      SUCCEEDED: 0,
      DLQ_EXHAUSTED: 0,
      QUARANTINED: 0,
    };

    const now = Date.now();
    let last1h = 0;
    let last24h = 0;
    let firstPassSucceeded = 0;
    for (const row of all) {
      statusCounts[row.status] += 1;
      const age = now - row.createdAt.getTime();
      if (age <= 3600_000) last1h += 1;
      if (age <= 86400_000) last24h += 1;
      if (row.status === 'SUCCEEDED' && row.attemptCount === 0) firstPassSucceeded += 1;
    }

    const nonZeroLatencies = this.auditLogs
      .map((l) => l.latencyMs)
      .filter((ms) => ms > 0)
      .sort((a, b) => a - b);
    const avgLatency =
      nonZeroLatencies.length > 0
        ? Math.round(nonZeroLatencies.reduce((sum, ms) => sum + ms, 0) / nonZeroLatencies.length)
        : 0;
    const p95Latency =
      nonZeroLatencies.length > 0
        ? nonZeroLatencies[Math.min(nonZeroLatencies.length - 1, Math.floor(nonZeroLatencies.length * 0.95))]!
        : 0;

    const healingEventIds = new Set(
      this.auditLogs.filter((l) => l.toState === 'HEALING').map((l) => l.eventId)
    );
    const healedSucceeded = all.filter(
      (e) => e.status === 'SUCCEEDED' && healingEventIds.has(e.id)
    ).length;

    return {
      total_events: all.length,
      throughput_last_1h: last1h,
      throughput_last_24h: last24h,
      status_counts: statusCounts,
      first_pass_success_rate_pct:
        all.length > 0 ? Number(((firstPassSucceeded / all.length) * 100).toFixed(2)) : 0,
      avg_processing_latency_ms: avgLatency,
      p95_processing_latency_ms: p95Latency,
      healing_recovery_rate_pct:
        healingEventIds.size > 0
          ? Number(((healedSucceeded / healingEventIds.size) * 100).toFixed(2))
          : 0,
      healed_succeeded_count: healedSucceeded,
      healing_attempted_count: healingEventIds.size,
      dlq_depth: this.deadLetters.filter((d) => d.replayedAt === null).length,
      quarantined_count: statusCounts.QUARANTINED,
      time_series: [],
      retry_distribution: [],
      generated_at: new Date().toISOString(),
    };
  }

  async clearAllData(): Promise<ClearAllDataResult> {
    const eventsDeleted = this.events.size;
    const auditLogsDeleted = this.auditLogs.length;
    const dlqDeleted = this.deadLetters.length;
    this.events.clear();
    this.idempotencyIndex.clear();
    this.auditLogs = [];
    this.deadLetters = [];
    return { eventsDeleted, auditLogsDeleted, dlqDeleted };
  }
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private locks = new Set<string>();
  private records = new Map<string, CachedIdempotencyRecord>();
  public healthy = true;

  async acquireLock(idempotencyKey: string): Promise<boolean> {
    if (this.locks.has(idempotencyKey)) {
      return false;
    }
    this.locks.add(idempotencyKey);
    return true;
  }

  async releaseLock(idempotencyKey: string): Promise<void> {
    this.locks.delete(idempotencyKey);
  }

  async getCachedRecord(idempotencyKey: string): Promise<CachedIdempotencyRecord | null> {
    return this.records.get(idempotencyKey) ?? null;
  }

  async setCachedRecord(idempotencyKey: string, record: CachedIdempotencyRecord): Promise<void> {
    this.records.set(idempotencyKey, record);
  }

  async clearAll(): Promise<void> {
    this.locks.clear();
    this.records.clear();
  }

  async ping() {
    return this.healthy
      ? { ok: true, latencyMs: 1 }
      : { ok: false, latencyMs: 1, error: 'Simulated Redis outage' };
  }

  async close(): Promise<void> {
    this.locks.clear();
  }
}

export class SpyQueueProducer implements IngestionQueueProducer {
  public enqueued: IngestionQueueJobData[] = [];

  async enqueue(data: IngestionQueueJobData): Promise<string> {
    this.enqueued.push(data);
    return data.eventId;
  }

  async close(): Promise<void> {}
}
