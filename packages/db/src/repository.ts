import { and, asc, desc, eq, ilike, isNull, sql } from 'drizzle-orm';
import {
  computePayloadHash,
  protectRawPayload,
  redactSensitiveFields,
  type EventStatus,
  type FailureCategory,
} from '../../shared/src/index.ts';
import { db } from './client.ts';
import {
  deadLetterEvents,
  eventAuditLogs,
  ingestionEvents,
  users,
  type DeadLetterEventRow,
  type EventAuditLogRow,
  type IngestionEventRow,
} from './schema.ts';

export interface InsertEventIdempotentInput {
  id: string;
  idempotencyKey: string;
  sourceSystem: string;
  eventType: string;
  payloadHash: string;
  sanitizedPayload: Record<string, unknown>;
  rawPayloadEncrypted: string;
  maxAttempts: number;
  workerId: string;
  traceId?: string;
}

export interface InsertEventIdempotentResult {
  event: IngestionEventRow;
  created: boolean;
}

export interface ListEventsParams {
  status?: EventStatus;
  sourceSystem?: string;
  idempotencyKey?: string;
  limit: number;
  offset: number;
}

export interface TimeSeriesBucket {
  bucket: string;
  SUCCEEDED: number;
  HEALING: number;
  DLQ_EXHAUSTED: number;
  QUARANTINED: number;
  QUEUED: number;
}

export interface RetryDistributionBucket {
  attempts: string;
  count: number;
  avg_latency_ms: number;
}

export interface MetricsSummaryResult {
  total_events: number;
  throughput_last_1h: number;
  throughput_last_24h: number;
  status_counts: Record<EventStatus, number>;
  first_pass_success_rate_pct: number;
  avg_processing_latency_ms: number;
  p95_processing_latency_ms: number;
  healing_recovery_rate_pct: number;
  healed_succeeded_count: number;
  healing_attempted_count: number;
  dlq_depth: number;
  quarantined_count: number;
  time_series: TimeSeriesBucket[];
  retry_distribution: RetryDistributionBucket[];
  generated_at: string;
}

export interface DeadLetterWithEvent {
  dlq: DeadLetterEventRow;
  event: IngestionEventRow;
}

export interface ClearAllDataResult {
  eventsDeleted: number;
  auditLogsDeleted: number;
  dlqDeleted: number;
}

/**
 * Abstraction interface allowing both live PostgreSQL Drizzle execution and
 * deterministic in-memory unit/integration testing without network coupling.
 */
export interface EventRepository {
  insertIdempotentEvent(input: InsertEventIdempotentInput): Promise<InsertEventIdempotentResult>;
  findByIdempotencyKey(idempotencyKey: string): Promise<IngestionEventRow | null>;
  findById(eventId: string): Promise<IngestionEventRow | null>;
  getEventWithHistory(eventId: string): Promise<{
    event: IngestionEventRow;
    auditLogs: EventAuditLogRow[];
    deadLetterRecords: DeadLetterEventRow[];
  } | null>;
  listEvents(params: ListEventsParams): Promise<{
    items: IngestionEventRow[];
    total: number;
  }>;
  transitionEventState(params: {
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
  }): Promise<IngestionEventRow>;
  recordDeadLetter(params: {
    id: string;
    eventId: string;
    failureCategory: FailureCategory;
    diagnosticReport: Record<string, unknown>;
  }): Promise<DeadLetterEventRow>;
  listDeadLetterEvents(params: {
    includeReplayed: boolean;
    limit: number;
    offset: number;
  }): Promise<{
    items: DeadLetterWithEvent[];
    total: number;
  }>;
  updateDeadLetterPayload(params: {
    dlqId: string;
    payload: Record<string, unknown>;
    workerId: string;
    resolvedBy?: string;
  }): Promise<DeadLetterWithEvent | null>;
  replayDeadLetterEvent(params: {
    dlqId: string;
    workerId: string;
    resolvedBy: string;
    maxAttempts: number;
  }): Promise<DeadLetterWithEvent | null>;
  getMetricsSummary(): Promise<MetricsSummaryResult>;
  clearAllData(): Promise<ClearAllDataResult>;
}

export async function getOrCreateUser(uid: string, email: string) {
  try {
    const result = await db
      .insert(users)
      .values({ uid, email })
      .onConflictDoUpdate({
        target: users.uid,
        set: { email },
      })
      .returning();
    return result[0]!;
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export const postgresEventRepository: EventRepository = {
  /**
   * Transactional insert using PostgreSQL unique index on idempotency_key.
   * ON CONFLICT DO NOTHING guarantees only one concurrent writer wins creation
   * while racing callers deterministically retrieve the existing row.
   */
  async insertIdempotentEvent(input) {
    try {
      return await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(ingestionEvents)
          .values({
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
          })
          .onConflictDoNothing({ target: ingestionEvents.idempotencyKey })
          .returning();

        if (inserted.length > 0) {
          const createdRow = inserted[0]!;
          await tx.insert(eventAuditLogs).values({
            eventId: createdRow.id,
            fromState: null,
            toState: 'QUEUED',
            workerId: input.workerId,
            latencyMs: 0,
            metadata: {
              source_system: input.sourceSystem,
              event_type: input.eventType,
              payload_hash: input.payloadHash,
              initial_payload: input.sanitizedPayload,
              trace_id: input.traceId ?? null,
            },
          });
          return { event: createdRow, created: true };
        }

        const existing = await tx
          .select()
          .from(ingestionEvents)
          .where(eq(ingestionEvents.idempotencyKey, input.idempotencyKey))
          .limit(1);

        if (!existing[0]) {
          throw new Error('Idempotent conflict occurred but existing row could not be located.');
        }

        return { event: existing[0], created: false };
      });
    } catch (error) {
      console.error('Failed to insert idempotent event:', error);
      throw new Error('Database write failed. Please try again later.', { cause: error });
    }
  },

  async findByIdempotencyKey(idempotencyKey) {
    try {
      const rows = await db
        .select()
        .from(ingestionEvents)
        .where(eq(ingestionEvents.idempotencyKey, idempotencyKey))
        .limit(1);
      return rows[0] ?? null;
    } catch (error) {
      console.error('Failed to query event by idempotency key:', error);
      throw new Error('Database query failed. Please try again later.', { cause: error });
    }
  },

  async findById(eventId) {
    try {
      const rows = await db
        .select()
        .from(ingestionEvents)
        .where(eq(ingestionEvents.id, eventId))
        .limit(1);
      return rows[0] ?? null;
    } catch (error) {
      console.error('Failed to query event by id:', error);
      throw new Error('Database query failed. Please try again later.', { cause: error });
    }
  },

  async getEventWithHistory(eventId) {
    try {
      const [eventRows, auditRows, dlqRows] = await Promise.all([
        db.select().from(ingestionEvents).where(eq(ingestionEvents.id, eventId)).limit(1),
        db
          .select()
          .from(eventAuditLogs)
          .where(eq(eventAuditLogs.eventId, eventId))
          .orderBy(asc(eventAuditLogs.createdAt)),
        db
          .select()
          .from(deadLetterEvents)
          .where(eq(deadLetterEvents.eventId, eventId))
          .orderBy(desc(deadLetterEvents.createdAt)),
      ]);

      if (!eventRows[0]) return null;
      return {
        event: eventRows[0],
        auditLogs: auditRows,
        deadLetterRecords: dlqRows,
      };
    } catch (error) {
      console.error('Failed to fetch event history:', error);
      throw new Error('Database query failed. Please try again later.', { cause: error });
    }
  },

  async listEvents(params) {
    try {
      const conditions = [];
      if (params.status) {
        conditions.push(eq(ingestionEvents.status, params.status));
      }
      if (params.sourceSystem) {
        conditions.push(eq(ingestionEvents.sourceSystem, params.sourceSystem));
      }
      if (params.idempotencyKey) {
        conditions.push(ilike(ingestionEvents.idempotencyKey, `%${params.idempotencyKey}%`));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, countRows] = await Promise.all([
        db
          .select()
          .from(ingestionEvents)
          .where(whereClause)
          .orderBy(desc(ingestionEvents.createdAt))
          .limit(params.limit)
          .offset(params.offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(ingestionEvents)
          .where(whereClause),
      ]);

      return {
        items,
        total: countRows[0]?.count ?? 0,
      };
    } catch (error) {
      console.error('Failed to list ingestion events:', error);
      throw new Error('Database query failed. Please try again later.', { cause: error });
    }
  },

  async transitionEventState(params) {
    try {
      return await db.transaction(async (tx) => {
        const updateValues: Partial<typeof ingestionEvents.$inferInsert> = {
          status: params.toState,
          updatedAt: new Date(),
        };

        if (params.attemptCount !== undefined) {
          updateValues.attemptCount = params.attemptCount;
        }
        if (params.sanitizedPayload !== undefined) {
          updateValues.sanitizedPayload = params.sanitizedPayload;
        }
        if (params.lastErrorCode !== undefined) {
          updateValues.lastErrorCode = params.lastErrorCode;
        }
        if (params.lastErrorReason !== undefined) {
          updateValues.lastErrorReason = params.lastErrorReason;
        }

        const updatedRows = await tx
          .update(ingestionEvents)
          .set(updateValues)
          .where(eq(ingestionEvents.id, params.eventId))
          .returning();

        if (!updatedRows[0]) {
          throw new Error(`Ingestion event ${params.eventId} not found for state transition.`);
        }

        await tx.insert(eventAuditLogs).values({
          eventId: params.eventId,
          fromState: params.fromState,
          toState: params.toState,
          workerId: params.workerId,
          latencyMs: Math.max(0, Math.round(params.latencyMs)),
          metadata: params.metadata ?? {},
        });

        return updatedRows[0];
      });
    } catch (error) {
      console.error('Failed to transition event state:', error);
      throw new Error('Database state transition failed. Please try again later.', {
        cause: error,
      });
    }
  },

  async recordDeadLetter(params) {
    try {
      const inserted = await db
        .insert(deadLetterEvents)
        .values({
          id: params.id,
          eventId: params.eventId,
          failureCategory: params.failureCategory,
          diagnosticReport: params.diagnosticReport,
        })
        .returning();
      return inserted[0]!;
    } catch (error) {
      console.error('Failed to record dead letter event:', error);
      throw new Error('Database dead-letter write failed. Please try again later.', {
        cause: error,
      });
    }
  },

  async listDeadLetterEvents(params) {
    try {
      const whereClause = params.includeReplayed
        ? undefined
        : isNull(deadLetterEvents.replayedAt);

      const [rows, countRows] = await Promise.all([
        db
          .select({
            dlq: deadLetterEvents,
            event: ingestionEvents,
          })
          .from(deadLetterEvents)
          .innerJoin(ingestionEvents, eq(deadLetterEvents.eventId, ingestionEvents.id))
          .where(whereClause)
          .orderBy(desc(deadLetterEvents.createdAt))
          .limit(params.limit)
          .offset(params.offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(deadLetterEvents)
          .where(whereClause),
      ]);

      return {
        items: rows,
        total: countRows[0]?.count ?? 0,
      };
    } catch (error) {
      console.error('Failed to list dead-letter events:', error);
      throw new Error('Database dead-letter query failed. Please try again later.', {
        cause: error,
      });
    }
  },

  async updateDeadLetterPayload(params) {
    try {
      return await db.transaction(async (tx) => {
        const dlqRows = await tx
          .select()
          .from(deadLetterEvents)
          .where(eq(deadLetterEvents.id, params.dlqId))
          .limit(1);

        const dlqRow = dlqRows[0];
        if (!dlqRow) return null;

        const sanitized = redactSensitiveFields(params.payload);
        const newHash = computePayloadHash(params.payload);
        const encrypted = protectRawPayload(params.payload);

        const updatedEventRows = await tx
          .update(ingestionEvents)
          .set({
            sanitizedPayload: sanitized,
            payloadHash: newHash,
            rawPayloadEncrypted: encrypted,
            updatedAt: new Date(),
          })
          .where(eq(ingestionEvents.id, dlqRow.eventId))
          .returning();

        const updatedEvent = updatedEventRows[0];
        if (!updatedEvent) return null;

        await tx.insert(eventAuditLogs).values({
          eventId: updatedEvent.id,
          fromState: updatedEvent.status,
          toState: updatedEvent.status,
          workerId: params.workerId,
          latencyMs: 0,
          metadata: {
            action: 'DLQ_PAYLOAD_EDITED',
            dlq_id: dlqRow.id,
            resolved_by: params.resolvedBy ?? 'operator-console',
            new_payload_hash: newHash,
          },
        });

        return { dlq: dlqRow, event: updatedEvent };
      });
    } catch (error) {
      console.error('Failed to update DLQ payload:', error);
      throw new Error('Database DLQ payload update failed. Please try again later.', {
        cause: error,
      });
    }
  },

  async replayDeadLetterEvent(params) {
    try {
      return await db.transaction(async (tx) => {
        const dlqRows = await tx
          .select()
          .from(deadLetterEvents)
          .where(eq(deadLetterEvents.id, params.dlqId))
          .limit(1);

        const dlqRow = dlqRows[0];
        if (!dlqRow) return null;

        const existingEventRows = await tx
          .select()
          .from(ingestionEvents)
          .where(eq(ingestionEvents.id, dlqRow.eventId))
          .limit(1);
        const prevEvent = existingEventRows[0];
        if (!prevEvent) return null;

        const now = new Date();
        const updatedDlqRows = await tx
          .update(deadLetterEvents)
          .set({
            replayedAt: now,
            resolvedBy: params.resolvedBy,
          })
          .where(eq(deadLetterEvents.id, dlqRow.id))
          .returning();

        const updatedEventRows = await tx
          .update(ingestionEvents)
          .set({
            status: 'QUEUED',
            attemptCount: 0,
            maxAttempts: params.maxAttempts,
            lastErrorCode: null,
            lastErrorReason: null,
            updatedAt: now,
          })
          .where(eq(ingestionEvents.id, dlqRow.eventId))
          .returning();

        await tx.insert(eventAuditLogs).values({
          eventId: dlqRow.eventId,
          fromState: prevEvent.status,
          toState: 'QUEUED',
          workerId: params.workerId,
          latencyMs: 0,
          metadata: {
            action: 'DLQ_MANUAL_REPLAY',
            dlq_id: dlqRow.id,
            resolved_by: params.resolvedBy,
            reset_max_attempts: params.maxAttempts,
          },
        });

        return {
          dlq: updatedDlqRows[0]!,
          event: updatedEventRows[0]!,
        };
      });
    } catch (error) {
      console.error('Failed to replay DLQ event:', error);
      throw new Error('Database DLQ replay failed. Please try again later.', { cause: error });
    }
  },

  async getMetricsSummary() {
    try {
      const [
        statusRows,
        throughputRows,
        latencyRows,
        healingRows,
        dlqRows,
        timeSeriesRows,
        retryDistRows,
      ] = await Promise.all([
        db
          .select({
            status: ingestionEvents.status,
            count: sql<number>`count(*)::int`,
          })
          .from(ingestionEvents)
          .groupBy(ingestionEvents.status),
        db
          .select({
            total: sql<number>`count(*)::int`,
            last1h: sql<number>`count(*) filter (where ${ingestionEvents.createdAt} >= now() - interval '1 hour')::int`,
            last24h: sql<number>`count(*) filter (where ${ingestionEvents.createdAt} >= now() - interval '24 hours')::int`,
            firstPassSucceeded: sql<number>`count(*) filter (where ${ingestionEvents.status} = 'SUCCEEDED' and ${ingestionEvents.attemptCount} = 0)::int`,
          })
          .from(ingestionEvents),
        db
          .select({
            avgLatencyMs: sql<number>`coalesce(round(avg(${eventAuditLogs.latencyMs}))::int, 0)`,
            p95LatencyMs: sql<number>`coalesce(round(percentile_cont(0.95) within group (order by ${eventAuditLogs.latencyMs}))::int, 0)`,
          })
          .from(eventAuditLogs)
          .where(sql`${eventAuditLogs.latencyMs} > 0`),
        db
          .select({
            healingAttempted: sql<number>`count(distinct ${eventAuditLogs.eventId}) filter (where ${eventAuditLogs.toState} = 'HEALING')::int`,
            healedSucceeded: sql<number>`count(distinct ${ingestionEvents.id}) filter (where ${ingestionEvents.status} = 'SUCCEEDED' and ${ingestionEvents.attemptCount} > 0)::int`,
          })
          .from(ingestionEvents)
          .leftJoin(eventAuditLogs, eq(eventAuditLogs.eventId, ingestionEvents.id)),
        db
          .select({
            unresolvedDlq: sql<number>`count(*) filter (where ${deadLetterEvents.replayedAt} is null)::int`,
          })
          .from(deadLetterEvents),
        db
          .select({
            bucket: sql<string>`to_char(date_trunc('minute', ${ingestionEvents.createdAt}), 'HH24:MI')`,
            succeeded: sql<number>`count(*) filter (where ${ingestionEvents.status} = 'SUCCEEDED')::int`,
            healing: sql<number>`count(*) filter (where ${ingestionEvents.status} = 'HEALING')::int`,
            dlqExhausted: sql<number>`count(*) filter (where ${ingestionEvents.status} = 'DLQ_EXHAUSTED')::int`,
            quarantined: sql<number>`count(*) filter (where ${ingestionEvents.status} = 'QUARANTINED')::int`,
            queued: sql<number>`count(*) filter (where ${ingestionEvents.status} in ('QUEUED', 'VALIDATING', 'PROCESSING'))::int`,
          })
          .from(ingestionEvents)
          .groupBy(sql`date_trunc('minute', ${ingestionEvents.createdAt})`)
          .orderBy(sql`date_trunc('minute', ${ingestionEvents.createdAt}) asc`)
          .limit(24),
        db
          .select({
            attempts: ingestionEvents.attemptCount,
            count: sql<number>`count(distinct ${ingestionEvents.id})::int`,
            avgLatencyMs: sql<number>`coalesce(round(avg(${eventAuditLogs.latencyMs}))::int, 0)`,
          })
          .from(ingestionEvents)
          .leftJoin(eventAuditLogs, eq(eventAuditLogs.eventId, ingestionEvents.id))
          .groupBy(ingestionEvents.attemptCount)
          .orderBy(asc(ingestionEvents.attemptCount)),
      ]);

      const statusCounts: Record<EventStatus, number> = {
        QUEUED: 0,
        VALIDATING: 0,
        PROCESSING: 0,
        HEALING: 0,
        SUCCEEDED: 0,
        DLQ_EXHAUSTED: 0,
        QUARANTINED: 0,
      };

      for (const row of statusRows) {
        statusCounts[row.status] = row.count;
      }

      const totalEvents = throughputRows[0]?.total ?? 0;
      const firstPassSucceeded = throughputRows[0]?.firstPassSucceeded ?? 0;
      const firstPassSuccessRatePct =
        totalEvents > 0 ? Number(((firstPassSucceeded / totalEvents) * 100).toFixed(2)) : 0;

      const healingAttempted = healingRows[0]?.healingAttempted ?? 0;
      const healedSucceeded = healingRows[0]?.healedSucceeded ?? 0;
      const healingRecoveryRatePct =
        healingAttempted > 0
          ? Number(((healedSucceeded / healingAttempted) * 100).toFixed(2))
          : 0;

      const timeSeries: TimeSeriesBucket[] = timeSeriesRows.map((row) => ({
        bucket: row.bucket,
        SUCCEEDED: row.succeeded,
        HEALING: row.healing,
        DLQ_EXHAUSTED: row.dlqExhausted,
        QUARANTINED: row.quarantined,
        QUEUED: row.queued,
      }));

      const retryDistribution: RetryDistributionBucket[] = retryDistRows.map((row) => ({
        attempts:
          row.attempts === 0
            ? '0 Retries (Fast Path)'
            : row.attempts === 1
            ? '1 Retry (Healed)'
            : row.attempts === 2
            ? '2 Retries'
            : `${row.attempts}+ Retries`,
        count: row.count,
        avg_latency_ms: row.avgLatencyMs,
      }));

      return {
        total_events: totalEvents,
        throughput_last_1h: throughputRows[0]?.last1h ?? 0,
        throughput_last_24h: throughputRows[0]?.last24h ?? 0,
        status_counts: statusCounts,
        first_pass_success_rate_pct: firstPassSuccessRatePct,
        avg_processing_latency_ms: latencyRows[0]?.avgLatencyMs ?? 0,
        p95_processing_latency_ms: latencyRows[0]?.p95LatencyMs ?? 0,
        healing_recovery_rate_pct: healingRecoveryRatePct,
        healed_succeeded_count: healedSucceeded,
        healing_attempted_count: healingAttempted,
        dlq_depth: dlqRows[0]?.unresolvedDlq ?? 0,
        quarantined_count: statusCounts.QUARANTINED,
        time_series: timeSeries,
        retry_distribution: retryDistribution,
        generated_at: new Date().toISOString(),
      };
    } catch (error) {
      console.error('Failed to aggregate metrics summary:', error);
      throw new Error('Database metrics aggregation failed. Please try again later.', {
        cause: error,
      });
    }
  },

  async clearAllData() {
    try {
      return await db.transaction(async (tx) => {
        const deletedDlq = await tx
          .delete(deadLetterEvents)
          .returning({ id: deadLetterEvents.id });
        const deletedAudit = await tx
          .delete(eventAuditLogs)
          .returning({ id: eventAuditLogs.id });
        const deletedEvents = await tx
          .delete(ingestionEvents)
          .returning({ id: ingestionEvents.id });

        return {
          eventsDeleted: deletedEvents.length,
          auditLogsDeleted: deletedAudit.length,
          dlqDeleted: deletedDlq.length,
        };
      });
    } catch (error) {
      console.error('Failed to clear ingestion data:', error);
      throw new Error('Database reset failed. Please try again later.', {
        cause: error,
      });
    }
  },
};
