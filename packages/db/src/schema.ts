import { relations } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const ingestionStatusEnum = pgEnum('ingestion_status', [
  'QUEUED',
  'VALIDATING',
  'PROCESSING',
  'HEALING',
  'SUCCEEDED',
  'DLQ_EXHAUSTED',
  'QUARANTINED',
]);

/**
 * Authenticated operator accounts synchronized with Firebase Auth UID.
 */
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * PostgreSQL source of truth for every ingested event in RESILIX.
 * Unique constraint on idempotency_key enforces database-level deduplication
 * under concurrent at-least-once delivery.
 */
export const ingestionEvents = pgTable(
  'ingestion_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    idempotencyKey: text('idempotency_key').notNull(),
    sourceSystem: text('source_system').notNull(),
    eventType: text('event_type').notNull(),
    payloadHash: text('payload_hash').notNull(),
    sanitizedPayload: jsonb('sanitized_payload').$type<Record<string, unknown>>().notNull(),
    rawPayloadEncrypted: text('raw_payload_encrypted').notNull(),
    status: ingestionStatusEnum('status').notNull().default('QUEUED'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    traceId: text('trace_id'),
    lastErrorCode: text('last_error_code'),
    lastErrorReason: text('last_error_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('ingestion_events_idempotency_key_uidx').on(table.idempotencyKey),
    index('ingestion_events_status_created_at_idx').on(table.status, table.createdAt),
    index('ingestion_events_source_system_idx').on(table.sourceSystem),
    index('ingestion_events_payload_hash_idx').on(table.payloadHash),
    index('ingestion_events_trace_id_idx').on(table.traceId),
  ]
);

/**
 * Immutable append-only state-transition audit ledger for every event lifecycle step.
 */
export const eventAuditLogs = pgTable(
  'event_audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => ingestionEvents.id, { onDelete: 'cascade' }),
    fromState: text('from_state'),
    toState: text('to_state').notNull(),
    workerId: text('worker_id').notNull(),
    latencyMs: integer('latency_ms').notNull().default(0),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('event_audit_logs_event_id_created_at_idx').on(table.eventId, table.createdAt),
    index('event_audit_logs_to_state_idx').on(table.toState),
  ]
);

/**
 * Dead-letter ledger capturing permanent validation/security failures
 * and retry-exhausted transient failures with full diagnostic reports.
 */
export const deadLetterEvents = pgTable(
  'dead_letter_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => ingestionEvents.id, { onDelete: 'cascade' }),
    failureCategory: text('failure_category').notNull(),
    diagnosticReport: jsonb('diagnostic_report').$type<Record<string, unknown>>().notNull(),
    replayedAt: timestamp('replayed_at', { withTimezone: true }),
    resolvedBy: text('resolved_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('dead_letter_events_event_id_idx').on(table.eventId),
    index('dead_letter_events_failure_category_idx').on(table.failureCategory),
  ]
);

export const ingestionEventsRelations = relations(ingestionEvents, ({ many }) => ({
  auditLogs: many(eventAuditLogs),
  deadLetterRecords: many(deadLetterEvents),
}));

export const eventAuditLogsRelations = relations(eventAuditLogs, ({ one }) => ({
  event: one(ingestionEvents, {
    fields: [eventAuditLogs.eventId],
    references: [ingestionEvents.id],
  }),
}));

export const deadLetterEventsRelations = relations(deadLetterEvents, ({ one }) => ({
  event: one(ingestionEvents, {
    fields: [deadLetterEvents.eventId],
    references: [ingestionEvents.id],
  }),
}));

export type IngestionEventRow = typeof ingestionEvents.$inferSelect;
export type NewIngestionEventRow = typeof ingestionEvents.$inferInsert;
export type EventAuditLogRow = typeof eventAuditLogs.$inferSelect;
export type NewEventAuditLogRow = typeof eventAuditLogs.$inferInsert;
export type DeadLetterEventRow = typeof deadLetterEvents.$inferSelect;
export type NewDeadLetterEventRow = typeof deadLetterEvents.$inferInsert;
