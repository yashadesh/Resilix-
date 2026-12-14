import { z } from 'zod';

export const EVENT_STATUSES = [
  'QUEUED',
  'VALIDATING',
  'PROCESSING',
  'HEALING',
  'SUCCEEDED',
  'DLQ_EXHAUSTED',
  'QUARANTINED',
] as const;

export type EventStatus = (typeof EVENT_STATUSES)[number];
export const EventStatusSchema = z.enum(EVENT_STATUSES);

export const TERMINAL_EVENT_STATUSES: ReadonlySet<EventStatus> = new Set([
  'SUCCEEDED',
  'DLQ_EXHAUSTED',
  'QUARANTINED',
]);

export const ERROR_CLASSIFICATIONS = ['TRANSIENT', 'PERMANENT'] as const;
export type ErrorClassification = (typeof ERROR_CLASSIFICATIONS)[number];
export const ErrorClassificationSchema = z.enum(ERROR_CLASSIFICATIONS);

export const FAILURE_CATEGORIES = [
  'PERMANENT_VALIDATION',
  'SECURITY_QUARANTINE',
  'DLQ_EXHAUSTED',
  'SCHEMA_VIOLATION',
] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];
export const FailureCategorySchema = z.enum(FAILURE_CATEGORIES);

export const LineItemSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  qty: z.union([z.number(), z.string()]),
  unit_price: z.union([z.number(), z.string()]),
  amount: z.union([z.number(), z.string()]),
});

export type RawLineItem = z.infer<typeof LineItemSchema>;

export interface NormalizedLineItem {
  id: string;
  description: string;
  qty: number;
  unit_price: number;
  amount: number;
}

export const FinancialDocumentPayloadSchema = z
  .object({
    document_type: z.enum(['INVOICE', 'FINANCIAL_STATEMENT', 'RECEIPT']).optional(),
    vendor_name: z.string().optional(),
    document_id: z.string().optional(),
    date: z.string().optional(),
    currency: z.string().optional(),
    line_items: z.array(LineItemSchema).optional(),
    subtotal: z.union([z.number(), z.string()]).optional(),
    tax_rate: z.union([z.number(), z.string()]).optional(),
    tax_amount: z.union([z.number(), z.string()]).optional(),
    grand_total: z.union([z.number(), z.string()]).optional(),
    raw_text: z.string().optional(),
    simulate_transient_failures: z.number().int().min(0).max(5).optional(),
  })
  .passthrough();

export type RawEventPayload = z.infer<typeof FinancialDocumentPayloadSchema>;

export const SOURCE_SYSTEM_PRESETS = [
  'stripe-payments',
  'billing-core',
  'erp-webhooks',
  'partner-gateway',
  'ledger-sync',
  'file-upload-pdf',
  'file-upload-csv',
  'file-upload-json',
  'file-upload-image',
] as const;

export const EVENT_TYPE_PRESETS = [
  'order.paid',
  'invoice.settled',
  'invoice.ingested',
  'document.upload',
  'settlement.commit',
  'document.pdf.ingested',
  'ledger.csv.batch_ingested',
  'webhook.json.file_ingested',
  'receipt.image.ocr_ingested',
] as const;

export const IngestEventRequestSchema = z.object({
  source_system: z
    .string()
    .min(1, 'source_system is required')
    .max(128)
    .regex(/^[a-zA-Z0-9._-]+$/, 'source_system must be alphanumeric with . _ -'),
  event_type: z
    .string()
    .min(1, 'event_type is required')
    .max(128)
    .regex(/^[a-zA-Z0-9._:-]+$/, 'event_type must be a valid dotted or colon-separated identifier'),
  payload: z.record(z.string(), z.unknown()).refine(
    (obj) => Object.keys(obj).length > 0,
    'payload must be a non-empty JSON object'
  ),
  max_attempts: z.number().int().min(1).max(3).default(3).optional(),
});

export type IngestEventRequest = z.infer<typeof IngestEventRequestSchema>;

export const IngestEventResponseSchema = z.object({
  event_id: z.string().uuid(),
  idempotency_key: z.string(),
  payload_hash: z.string(),
  trace_id: z.string().nullable().optional(),
  status: EventStatusSchema,
  idempotent_replay: z.boolean(),
  delivery_guarantee: z.literal('at_least_once_with_idempotent_deduplication'),
  received_at: z.string(),
});

export type IngestEventResponse = z.infer<typeof IngestEventResponseSchema>;

export const ListEventsQuerySchema = z.object({
  status: EventStatusSchema.optional(),
  source_system: z.string().min(1).max(128).optional(),
  idempotency_key: z.string().min(1).max(256).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export type ListEventsQuery = z.infer<typeof ListEventsQuerySchema>;

export const EventIdParamsSchema = z.object({
  id: z.string().uuid('Event ID must be a valid UUID'),
});

export const DlqIdParamsSchema = z.object({
  id: z.string().uuid('DLQ record ID must be a valid UUID'),
});

export const ListDlqQuerySchema = z.object({
  include_replayed: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .default(false),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const PatchDlqPayloadSchema = z.object({
  payload: z.record(z.string(), z.unknown()).refine(
    (obj) => Object.keys(obj).length > 0,
    'Updated payload must be a non-empty JSON object'
  ),
  resolved_by: z.string().min(1).max(128).optional(),
});

export const ReplayDlqBodySchema = z.object({
  resolved_by: z.string().min(1).max(128).default('operator-console').optional(),
  max_attempts: z.number().int().min(1).max(3).default(3).optional(),
});

export const BulkReplayDlqSchema = z.object({
  dlq_ids: z.array(z.string().uuid()).min(1).max(50),
  resolved_by: z.string().min(1).max(128).default('operator-console').optional(),
  max_attempts: z.number().int().min(1).max(3).default(3).optional(),
});

export const ResetWorkspaceRequestSchema = z.object({
  confirm: z.literal('CLEAR_ALL_DATA'),
});
export type ResetWorkspaceRequest = z.infer<typeof ResetWorkspaceRequestSchema>;

export const ResetWorkspaceResponseSchema = z.object({
  cleared: z.literal(true),
  deleted: z.object({
    events: z.number().int().nonnegative(),
    audit_logs: z.number().int().nonnegative(),
    dlq_records: z.number().int().nonnegative(),
  }),
  cleared_at: z.string(),
});
export type ResetWorkspaceResponse = z.infer<typeof ResetWorkspaceResponseSchema>;

export interface IngestionQueueJobData {
  eventId: string;
  idempotencyKey: string;
  sourceSystem: string;
  eventType: string;
  traceId?: string;
  /** W3C Trace Context carrier (`traceparent`, `tracestate`) propagated from API -> BullMQ -> Worker */
  traceContext?: Record<string, string>;
}

export interface DiagnosticIssue {
  code: string;
  classification: ErrorClassification;
  field: string;
  expected?: string | number;
  actual?: string | number;
  reason: string;
  repairable: boolean;
}

export class ProcessingError extends Error {
  public readonly code: string;
  public readonly classification: ErrorClassification;
  public readonly reason: string;
  public readonly field?: string;
  public readonly details?: Record<string, unknown>;

  constructor(params: {
    code: string;
    classification: ErrorClassification;
    reason: string;
    field?: string;
    details?: Record<string, unknown>;
  }) {
    super(params.reason);
    this.name = 'ProcessingError';
    this.code = params.code;
    this.classification = params.classification;
    this.reason = params.reason;
    this.field = params.field;
    this.details = params.details;
  }
}

// ---------------------------------------------------------------------------
// Universal Multi-Format File Ingestion Contracts (PDF, CSV, JSON, Image)
// ---------------------------------------------------------------------------

export const SUPPORTED_FILE_FORMATS = ['pdf', 'csv', 'json', 'image'] as const;
export type FileFormat = (typeof SUPPORTED_FILE_FORMATS)[number];
export const FileFormatSchema = z.enum(SUPPORTED_FILE_FORMATS);

export const IsolatedCsvRowSchema = z.object({
  row_number: z.number().int().positive(),
  raw_values: z.record(z.string(), z.unknown()),
  reason: z.string(),
});
export type IsolatedCsvRow = z.infer<typeof IsolatedCsvRowSchema>;

export const FileMetadataSchema = z.object({
  format: FileFormatSchema,
  filename: z.string().min(1).max(255),
  mime_type: z.string().min(1).max(128),
  size_bytes: z.number().int().nonnegative(),
  sha256_bytes: z.string().length(64),
  adapter_name: z.string().min(1),
  page_count: z.number().int().nonnegative().optional(),
  row_count: z.number().int().nonnegative().optional(),
  valid_row_count: z.number().int().nonnegative().optional(),
  isolated_rows: z.array(IsolatedCsvRowSchema).optional(),
  sanitized_zero_width_count: z.number().int().nonnegative().optional(),
  hidden_text_detected: z.boolean().optional(),
  security_flags: z.array(z.string()).optional(),
  ocr_engine: z.string().optional(),
  statement_detected: z.boolean().optional(),
  synthesized_fields: z.array(z.string()).optional(),
});
export type FileMetadata = z.infer<typeof FileMetadataSchema>;

export const IngestFileResponseSchema = IngestEventResponseSchema.extend({
  file_meta: FileMetadataSchema,
});
export type IngestFileResponse = z.infer<typeof IngestFileResponseSchema>;

export interface RawFileInput {
  filename: string;
  mimeType: string;
  bytes: Buffer;
  sourceSystem?: string;
}

export interface ParsedIngestionDocument {
  format: FileFormat;
  sourceSystem: string;
  eventType: string;
  payload: Record<string, unknown>;
  fileMeta: FileMetadata;
}

export type VisionOcrExtractor = (params: {
  bytes: Buffer;
  mimeType: string;
  filename: string;
}) => Promise<{
  payload: Record<string, unknown>;
  ocrEngine: string;
}>;

export interface AdapterParseOptions {
  visionOcrExtractor?: VisionOcrExtractor;
}

export interface IngestionSourceAdapter {
  readonly name: string;
  readonly format: FileFormat;
  readonly mimeTypes: ReadonlyArray<string>;
  readonly extensions: ReadonlyArray<string>;
  parse(input: RawFileInput, options?: AdapterParseOptions): Promise<ParsedIngestionDocument>;
}

