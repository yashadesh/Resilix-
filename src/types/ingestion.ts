export type JobStatus =
  | 'QUEUED'
  | 'SANITIZING'
  | 'EXTRACTING_TIER1'
  | 'VERIFYING'
  | 'VERIFIED'
  | 'HEALING_RETRY_1'
  | 'HEALING_RETRY_2'
  | 'DEAD_LETTER_QUEUE'
  | 'QUARANTINED';

export type DocumentType = 'INVOICE' | 'FINANCIAL_STATEMENT' | 'RECEIPT';

export interface LineItem {
  id: string;
  description: string;
  qty: number;
  unit_price: number;
  amount: number;
  confidence: number;
}

export interface ExtractedDocument {
  document_type: DocumentType;
  vendor_name: string;
  document_id: string;
  date: string;
  currency: string;
  line_items: LineItem[];
  subtotal: number;
  tax_rate: number;
  tax_amount: number;
  grand_total: number;
}

export type ValidationErrorCode =
  | 'ROW_MATH_MISMATCH'
  | 'COLUMN_SUM_MISMATCH'
  | 'GRAND_TOTAL_MISMATCH'
  | 'VENDOR_HALLUCINATION'
  | 'DOC_ID_HALLUCINATION';

export interface ValidationError {
  code: ValidationErrorCode | string;
  field: string;
  expected: number | string;
  actual: number | string;
  message: string;
}

export interface ValidationResult {
  passed: boolean;
  errors: ValidationError[];
}

export interface CheckSummary {
  id: 'ROW_MATH' | 'COLUMN_SUM' | 'GRAND_TOTAL' | 'SOURCE_GROUNDING';
  label: string;
  rule: string;
  passed: boolean;
  errorCount: number;
}

export type ModelTier =
  | 'NONE'
  | 'DETERMINISTIC_RULES'
  | 'TIER1_FLASH_LITE'
  | 'TIER2_HYDROGEN_REASONING'
  | 'HUMAN_REVIEWER';

export interface AuditEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly fromStatus: JobStatus | null;
  readonly toStatus: JobStatus;
  readonly latencyMs: number;
  readonly modelTier: ModelTier;
  readonly modelName: string;
  readonly costUsd: number;
  readonly message: string;
  readonly validationErrors: readonly ValidationError[];
}

export interface SanitizationResult {
  safe: boolean;
  threatType?: string;
  matchedPattern?: string;
  details: string;
  latencyMs: number;
}

export interface ExtractionAttempt {
  attempt: number;
  stage: 'EXTRACTING_TIER1' | 'HEALING_RETRY_1' | 'HEALING_RETRY_2' | 'HUMAN_REVIEW';
  modelTier: ModelTier;
  modelName: string;
  document: ExtractedDocument;
  validation: ValidationResult;
  latencyMs: number;
  costUsd: number;
  timestamp: string;
}

export interface IngestionJob {
  id: string;
  fileName: string;
  fileSizeBytes: number;
  mimeType: string;
  sha256Hash: string;
  isDuplicateHit: boolean;
  duplicateOfJobId?: string;
  sourceMode: 'SCENARIO' | 'LIVE_GEMINI';
  scenarioId?: string;
  status: JobStatus;
  rawText: string;
  extractedDocument: ExtractedDocument | null;
  attempts: ExtractionAttempt[];
  validationResult: ValidationResult | null;
  sanitizationResult: SanitizationResult | null;
  retryCount: number;
  totalLatencyMs: number;
  totalCostUsd: number;
  baselineTier2CostUsd: number;
  createdAt: string;
  updatedAt: string;
  auditLog: readonly AuditEvent[];
  humanResolutionNotes?: string;
  errorMessage?: string;
}

export type ActiveTab = 'pipeline' | 'dlq' | 'telemetry' | 'architecture';

/**
 * Strict finite state machine transition table for IngestionJob.
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<JobStatus, readonly JobStatus[]>> = Object.freeze({
  QUEUED: ['SANITIZING', 'VERIFIED'],
  SANITIZING: ['EXTRACTING_TIER1', 'QUARANTINED'],
  EXTRACTING_TIER1: ['VERIFYING', 'DEAD_LETTER_QUEUE'],
  VERIFYING: ['VERIFIED', 'HEALING_RETRY_1', 'HEALING_RETRY_2', 'DEAD_LETTER_QUEUE'],
  HEALING_RETRY_1: ['VERIFYING', 'HEALING_RETRY_2', 'DEAD_LETTER_QUEUE'],
  HEALING_RETRY_2: ['VERIFYING', 'DEAD_LETTER_QUEUE'],
  DEAD_LETTER_QUEUE: ['VERIFIED', 'QUARANTINED', 'HEALING_RETRY_1'],
  VERIFIED: [],
  QUARANTINED: [],
});
