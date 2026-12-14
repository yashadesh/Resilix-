/**
 * Browser-local RESILIX execution engine used ONLY when the frontend is served
 * from a static SPA host (such as Vercel with `rewrites -> /index.html`) where
 * no live Express/Fastify API server is mounted on the same origin.
 *
 * When a real backend API returns JSON (AI Studio, local dev, Docker, or a
 * configured VITE_API_BASE_URL), this module is never invoked.
 */
import {
  evaluateAndHealPayload,
  parseNumericValue,
  stripZeroWidthChars,
} from '../../../../packages/shared/src/healing.ts';
import {
  EVENT_STATUSES,
  IngestEventRequestSchema,
  PatchDlqPayloadSchema,
  ResetWorkspaceRequestSchema,
  type EventStatus,
} from '../../../../packages/shared/src/schemas.ts';
import type {
  ApiAuditLog,
  ApiDeadLetterItem,
  ApiDeadLetterRecord,
  ApiFileIngestResponse,
  ApiFileMetadata,
  ApiHealthResponse,
  ApiIngestResponse,
  ApiIngestionEvent,
  ApiMetricsSummary,
  ApiResetWorkspaceResponse,
  ApiRetryBucket,
  ApiTimeSeriesBucket,
  ApiTraceSpan,
} from './api.ts';

const STORAGE_KEY = 'resilix_static_workspace_v1';

interface StaticWorkspaceState {
  events: ApiIngestionEvent[];
  auditLogs: ApiAuditLog[];
  dlqRecords: ApiDeadLetterRecord[];
  traceSpans: Record<string, ApiTraceSpan[]>;
}

function emptyState(): StaticWorkspaceState {
  return {
    events: [],
    auditLogs: [],
    dlqRecords: [],
    traceSpans: {},
  };
}

function loadState(): StaticWorkspaceState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw) as Partial<StaticWorkspaceState>;
    return {
      events: Array.isArray(parsed.events) ? parsed.events : [],
      auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : [],
      dlqRecords: Array.isArray(parsed.dlqRecords) ? parsed.dlqRecords : [],
      traceSpans:
        parsed.traceSpans && typeof parsed.traceSpans === 'object' ? parsed.traceSpans : {},
    };
  } catch {
    return emptyState();
  }
}

function saveState(state: StaticWorkspaceState): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors in restricted browser contexts
  }
}

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function generateHex(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length);
}

/**
 * Pure SHA-256 hex digest using Web Crypto when available with a deterministic
 * 64-hex fallback for non-secure test environments.
 */
async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch {
    // Fallback below
  }

  // Deterministic 256-bit (64 hex chars) hash fallback
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    const idx = i % 8;
    h[idx] = Math.imul((h[idx]! ^ b) + 0x9e3779b9, 0x85ebca6b) >>> 0;
    h[(idx + 1) % 8] = (h[(idx + 1) % 8]! ^ ((h[idx]! << 7) | (h[idx]! >>> 25))) >>> 0;
  }
  return h.map((v) => v.toString(16).padStart(8, '0')).join('');
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalize(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

function maskPiiValue(key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    const lowerKey = key.toLowerCase();
    if (lowerKey.includes('card') || lowerKey.includes('pan') || lowerKey.includes('ssn')) {
      return value.length > 4 ? `****-****-****-${value.slice(-4)}` : '****';
    }
    if (lowerKey.includes('email') && value.includes('@')) {
      const [local, domain] = value.split('@');
      return `${(local ?? '').slice(0, 2)}***@${domain}`;
    }
    return value
      .replace(/\b(?:\d[ -]*?){13,16}\b/g, '[REDACTED_CARD]')
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskPiiValue(key, item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskPiiValue(k, v);
    }
    return out;
  }
  return value;
}

function sanitizePayloadForStorage(payload: Record<string, unknown>): Record<string, unknown> {
  return maskPiiValue('', payload) as Record<string, unknown>;
}

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function buildAuditLog(
  eventId: string,
  fromState: string | null,
  toState: string,
  workerId: string,
  latencyMs: number,
  metadata: Record<string, unknown> = {}
): ApiAuditLog {
  return {
    id: generateUuid(),
    eventId,
    fromState,
    toState,
    workerId,
    latencyMs,
    metadata,
    createdAt: new Date().toISOString(),
  };
}

function processEventStateMachine(
  state: StaticWorkspaceState,
  event: ApiIngestionEvent,
  traceId: string,
  rootSpanId: string,
  t0: number
): void {
  const spans = state.traceSpans[traceId] ?? [];
  const workerId = 'resilix-browser-worker';
  const payload = structuredClone(event.sanitizedPayload);
  const simulatedFailures =
    typeof payload['simulate_transient_failures'] === 'number'
      ? Math.max(0, Math.floor(payload['simulate_transient_failures']))
      : 0;

  let cursor = t0 + 18;
  const workerRootSpanId = generateHex(16);

  // Transition QUEUED -> VALIDATING
  state.auditLogs.push(
    buildAuditLog(event.id, event.status, 'VALIDATING', workerId, 6, {
      trace_id: traceId,
      attempt: event.attemptCount + 1,
    })
  );
  event.status = 'VALIDATING';

  // Handle simulated transient failures (e.g. Chaos / Retry Exhaustion preset)
  if (simulatedFailures > 0) {
    let attempts = 0;
    while (attempts < simulatedFailures && attempts < event.maxAttempts) {
      attempts += 1;
      event.attemptCount = attempts;
      state.auditLogs.push(
        buildAuditLog(event.id, 'VALIDATING', 'QUEUED', workerId, 14 + attempts * 8, {
          trace_id: traceId,
          attempt: attempts,
          reason: `Simulated downstream transient timeout (${attempts}/${simulatedFailures})`,
        })
      );
      cursor += 16;
    }

    if (simulatedFailures >= event.maxAttempts) {
      event.status = 'DLQ_EXHAUSTED';
      event.lastErrorCode = 'SIMULATED_TRANSIENT_FAILURE';
      event.lastErrorReason = `Exhausted ${event.maxAttempts} retry attempts due to persistent transient downstream errors.`;
      event.updatedAt = new Date().toISOString();

      state.auditLogs.push(
        buildAuditLog(event.id, 'VALIDATING', 'DLQ_EXHAUSTED', workerId, 24, {
          trace_id: traceId,
          attempts: event.attemptCount,
          error_code: event.lastErrorCode,
        })
      );

      state.dlqRecords.unshift({
        id: generateUuid(),
        eventId: event.id,
        failureCategory: 'DLQ_EXHAUSTED',
        diagnosticReport: {
          error_code: event.lastErrorCode,
          reason: event.lastErrorReason,
          attempts_exhausted: event.attemptCount,
          issues: [
            {
              code: event.lastErrorCode,
              classification: 'TRANSIENT',
              field: 'simulate_transient_failures',
              reason: event.lastErrorReason,
              repairable: true,
            },
          ],
        },
        replayedAt: null,
        resolvedBy: null,
        createdAt: new Date().toISOString(),
      });

      spans.push({
        traceId,
        spanId: workerRootSpanId,
        parentSpanId: rootSpanId,
        name: 'worker.process_ingestion_event',
        service: 'resilix-worker',
        startTimeMs: t0 + 18,
        endTimeMs: cursor + 22,
        durationMs: cursor + 22 - (t0 + 18),
        status: 'ERROR',
        attributes: {
          'resilix.service': 'resilix-worker',
          'resilix.outcome': 'DLQ_EXHAUSTED',
          'resilix.attempts': event.attemptCount,
        },
      });
      state.traceSpans[traceId] = spans;
      return;
    }
  }

  // Pass 1: strict validation (applyRepairs: false)
  const validateStart = cursor;
  const check = evaluateAndHealPayload(payload, { applyRepairs: false });
  cursor += 9;

  spans.push({
    traceId,
    spanId: generateHex(16),
    parentSpanId: workerRootSpanId,
    name: 'worker.validate_payload',
    service: 'resilix-worker',
    startTimeMs: validateStart,
    endTimeMs: cursor,
    durationMs: cursor - validateStart,
    status: check.classification === 'PERMANENT' ? 'ERROR' : 'OK',
    attributes: {
      'resilix.classification': check.classification,
      'resilix.issue_count': check.issues.length,
    },
  });

  if (check.classification === 'PERMANENT') {
    const primaryIssue = check.issues[0];
    const isSecurity = primaryIssue?.code.startsWith('SECURITY_') ?? false;
    event.status = 'QUARANTINED';
    event.lastErrorCode = primaryIssue?.code ?? 'PERMANENT_VALIDATION_ERROR';
    event.lastErrorReason = primaryIssue?.reason ?? 'Permanent schema or security invariant failed.';
    event.updatedAt = new Date().toISOString();

    state.auditLogs.push(
      buildAuditLog(event.id, 'VALIDATING', 'QUARANTINED', workerId, 11, {
        trace_id: traceId,
        classification: 'PERMANENT',
        error_code: event.lastErrorCode,
        issues: check.issues,
      })
    );

    state.dlqRecords.unshift({
      id: generateUuid(),
      eventId: event.id,
      failureCategory: isSecurity ? 'SECURITY_QUARANTINE' : 'PERMANENT_VALIDATION',
      diagnosticReport: {
        error_code: event.lastErrorCode,
        reason: event.lastErrorReason,
        issues: check.issues,
      },
      replayedAt: null,
      resolvedBy: null,
      createdAt: new Date().toISOString(),
    });

    spans.push({
      traceId,
      spanId: workerRootSpanId,
      parentSpanId: rootSpanId,
      name: 'worker.process_ingestion_event',
      service: 'resilix-worker',
      startTimeMs: t0 + 18,
      endTimeMs: cursor + 8,
      durationMs: cursor + 8 - (t0 + 18),
      status: 'ERROR',
      attributes: {
        'resilix.service': 'resilix-worker',
        'resilix.outcome': 'QUARANTINED',
        'resilix.error_code': event.lastErrorCode,
      },
    });
    state.traceSpans[traceId] = spans;
    return;
  }

  let finalPayload = check.normalizedPayload;

  // Pass 2: Deterministic self-healing if recoverable drift was detected
  if (check.classification === 'TRANSIENT') {
    const healStart = cursor;
    const healed = evaluateAndHealPayload(payload, { applyRepairs: true });
    cursor += 12;

    state.auditLogs.push(
      buildAuditLog(event.id, 'VALIDATING', 'HEALING', workerId, 12, {
        trace_id: traceId,
        repairs_applied: healed.repairsApplied,
        issues_detected: check.issues.map((i) => i.code),
      })
    );

    spans.push({
      traceId,
      spanId: generateHex(16),
      parentSpanId: workerRootSpanId,
      name: 'worker.self_heal_payload',
      service: 'resilix-worker',
      startTimeMs: healStart,
      endTimeMs: cursor,
      durationMs: cursor - healStart,
      status: 'OK',
      attributes: {
        'resilix.repairs_count': healed.repairsApplied.length,
      },
    });

    event.status = 'HEALING';
    finalPayload = healed.normalizedPayload;
  }

  // PROCESSING -> SUCCEEDED
  const commitStart = cursor;
  state.auditLogs.push(
    buildAuditLog(event.id, event.status, 'PROCESSING', workerId, 7, {
      trace_id: traceId,
    })
  );
  cursor += 10;

  event.sanitizedPayload = finalPayload;
  event.status = 'SUCCEEDED';
  event.lastErrorCode = null;
  event.lastErrorReason = null;
  event.updatedAt = new Date().toISOString();

  state.auditLogs.push(
    buildAuditLog(event.id, 'PROCESSING', 'SUCCEEDED', workerId, 10, {
      trace_id: traceId,
      healed: check.classification === 'TRANSIENT',
    })
  );

  spans.push({
    traceId,
    spanId: generateHex(16),
    parentSpanId: workerRootSpanId,
    name: 'postgres.commit_event',
    service: 'resilix-worker',
    startTimeMs: commitStart,
    endTimeMs: cursor,
    durationMs: cursor - commitStart,
    status: 'OK',
    attributes: {
      'db.system': 'browser-local-ledger',
      'resilix.status': 'SUCCEEDED',
    },
  });

  spans.push({
    traceId,
    spanId: workerRootSpanId,
    parentSpanId: rootSpanId,
    name: 'worker.process_ingestion_event',
    service: 'resilix-worker',
    startTimeMs: t0 + 18,
    endTimeMs: cursor + 2,
    durationMs: cursor + 2 - (t0 + 18),
    status: 'OK',
    attributes: {
      'resilix.service': 'resilix-worker',
      'resilix.outcome': 'SUCCEEDED',
      'resilix.healed': check.classification === 'TRANSIENT',
    },
  });

  state.traceSpans[traceId] = spans;
}

// ---------------------------------------------------------------------------
// Browser-safe Multi-Format File Parsers (PDF, CSV, JSON, Image)
// ---------------------------------------------------------------------------

function extractPdfStringsFromBytes(bytes: Uint8Array): {
  lines: string[];
  rawText: string;
  hiddenTextDetected: boolean;
  securityFlags: string[];
  zeroWidthCount: number;
  pageCount: number;
} {
  const latin = new TextDecoder('latin1').decode(bytes);
  const securityFlags: string[] = [];

  const hasInvisibleRenderMode = /\b3\s+Tr\b/.test(latin);
  const hasWhiteFill = /\b1(?:\.0+)?\s+1(?:\.0+)?\s+1(?:\.0+)?\s+rg\b/.test(latin);
  if (hasInvisibleRenderMode) {
    securityFlags.push('PDF_INVISIBLE_TEXT_RENDER_MODE_3TR');
  }
  if (hasWhiteFill) {
    securityFlags.push('PDF_WHITE_ON_WHITE_TEXT_OPERATOR');
  }

  const lines: string[] = [];
  const tjRegex = /\(((?:\\.|[^\\()])*)\)\s*Tj/g;
  let match: RegExpExecArray | null = null;
  while ((match = tjRegex.exec(latin)) !== null) {
    const unescaped = match[1]!
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\')
      .trim();
    if (unescaped) lines.push(unescaped);
  }

  // Fallback if PDF uses plain readable text outside literal Tj operators
  if (lines.length === 0) {
    const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    const printable = utf8
      .split(/\r?\n/)
      .map((l) => l.replace(/[^\x20-\x7E\u20B9]/g, ' ').trim())
      .filter((l) => l.length > 3 && !l.startsWith('%PDF') && !/^\d+\s+\d+\s+obj/.test(l));
    lines.push(...printable.slice(0, 120));
  }

  const joined = lines.join('\n');
  const { cleaned, removedCount } = stripZeroWidthChars(joined);
  const pageMatches = latin.match(/\/Type\s*\/Page\b/g);

  return {
    lines: cleaned.split('\n').filter(Boolean),
    rawText: cleaned,
    hiddenTextDetected: hasInvisibleRenderMode || hasWhiteFill,
    securityFlags,
    zeroWidthCount: removedCount,
    pageCount: Math.max(1, pageMatches ? pageMatches.length : 1),
  };
}

function detectUpiProvider(text: string): string | null {
  const providers: Array<[RegExp, string]> = [
    [/paytm/i, 'Paytm UPI Statement'],
    [/phonepe/i, 'PhonePe UPI Statement'],
    [/google\s*pay|gpay/i, 'Google Pay UPI Statement'],
    [/bhim\s*upi/i, 'BHIM UPI Statement'],
    [/hdfc\s*bank/i, 'HDFC Bank Statement'],
    [/icici\s*bank/i, 'ICICI Bank Statement'],
    [/state\s*bank|sbi/i, 'SBI Bank Statement'],
    [/axis\s*bank/i, 'Axis Bank Statement'],
    [/kotak/i, 'Kotak Mahindra Bank Statement'],
    [/upi\s*ref|passbook|payments?\s+history|bank\s+statement/i, 'UPI & Bank Statement'],
  ];
  for (const [pattern, label] of providers) {
    if (pattern.test(text)) return label;
  }
  return null;
}

function parsePdfToPayload(
  bytes: Uint8Array,
  filename: string,
  sha256: string
): { payload: Record<string, unknown>; fileMeta: ApiFileMetadata } {
  const extracted = extractPdfStringsFromBytes(bytes);
  const { lines, rawText } = extracted;

  let vendorName = '';
  let documentId = '';
  let date = new Date().toISOString().slice(0, 10);
  let currency = 'INR';
  let subtotal: number | undefined;
  let taxAmount = 0;
  let grandTotal: number | undefined;
  const lineItems: Array<{
    id: string;
    description: string;
    qty: number;
    unit_price: number;
    amount: number;
  }> = [];

  for (const line of lines) {
    const vendorMatch = line.match(/^Vendor:\s*(.+)$/i);
    if (vendorMatch) {
      vendorName = vendorMatch[1]!.trim();
      continue;
    }
    const docMatch = line.match(/^Document\s*ID:\s*(.+)$/i);
    if (docMatch) {
      documentId = docMatch[1]!.trim();
      continue;
    }
    const dateMatch = line.match(/^Date:\s*(.+)$/i);
    if (dateMatch) {
      date = dateMatch[1]!.trim();
      continue;
    }
    const curMatch = line.match(/^Currency:\s*(.+)$/i);
    if (curMatch) {
      currency = curMatch[1]!.trim();
      continue;
    }
    const subMatch = line.match(/^Subtotal:\s*(.+)$/i);
    if (subMatch) {
      const val = parseNumericValue(subMatch[1]);
      if (val !== null) subtotal = val;
      continue;
    }
    const taxMatch = line.match(/^Tax(?:\s*Amount)?:\s*(.+)$/i);
    if (taxMatch) {
      const val = parseNumericValue(taxMatch[1]);
      if (val !== null) taxAmount = val;
      continue;
    }
    const totalMatch = line.match(/^Grand\s*Total:\s*(.+)$/i);
    if (totalMatch) {
      const val = parseNumericValue(totalMatch[1]);
      if (val !== null) grandTotal = val;
      continue;
    }

    const itemMatch = line.match(
      /^Item:\s*([^|]+)\|\s*([^|]+)\|\s*Qty:\s*([^|]+)\|\s*Unit\s*Price:\s*([^|]+)\|\s*Amount:\s*(.+)$/i
    );
    if (itemMatch) {
      const qty = parseNumericValue(itemMatch[3]) ?? 1;
      const unitPrice = parseNumericValue(itemMatch[4]) ?? 0;
      const amount = parseNumericValue(itemMatch[5]) ?? roundCurrency(qty * unitPrice);
      lineItems.push({
        id: itemMatch[1]!.trim(),
        description: itemMatch[2]!.trim(),
        qty,
        unit_price: unitPrice,
        amount,
      });
    }
  }

  let statementDetected = false;
  const synthesizedFields: string[] = [];

  // Auto-detect Paytm/PhonePe/Bank UPI statements when standard invoice headers are absent
  if (!vendorName || !documentId || lineItems.length === 0) {
    const provider = detectUpiProvider(rawText);
    if (provider) {
      statementDetected = true;
      if (!vendorName) {
        vendorName = provider;
        synthesizedFields.push('vendor_name');
      }
      if (!documentId) {
        documentId = `STMT-${sha256.slice(0, 10).toUpperCase()}`;
        synthesizedFields.push('document_id');
      }

      if (lineItems.length === 0) {
        let pendingDesc = '';
        let pendingRef = '';
        for (const line of lines) {
          if (/^(Paid to|Received from|Transfer to|Payment to|UPI\/)/i.test(line)) {
            pendingDesc = line;
            continue;
          }
          const refMatch = line.match(/UPI\s*Ref\s*No[:\s]*([A-Za-z0-9]+)/i);
          if (refMatch) {
            pendingRef = refMatch[1]!;
            continue;
          }
          const amtMatch = line.match(/^([+-]?)\s*(?:Rs\.?|INR|₹)\s*([\d,]+(?:\.\d{1,2})?)$/i);
          if (amtMatch) {
            const amount = parseNumericValue(amtMatch[2]) ?? 0;
            if (amount > 0) {
              const idx = lineItems.length + 1;
              lineItems.push({
                id: pendingRef ? `UPI-${pendingRef.slice(-6)}` : `UPI-${idx}`,
                description: pendingDesc || `UPI Transaction ${idx}`,
                qty: 1,
                unit_price: amount,
                amount,
              });
              pendingDesc = '';
              pendingRef = '';
            }
          }
        }
      }
    }
  }

  const computedSubtotal = roundCurrency(lineItems.reduce((sum, li) => sum + li.amount, 0));
  const finalSubtotal = subtotal ?? computedSubtotal;
  const finalGrandTotal = grandTotal ?? roundCurrency(finalSubtotal + taxAmount);

  const fileMeta: ApiFileMetadata = {
    format: 'pdf',
    filename,
    mime_type: 'application/pdf',
    size_bytes: bytes.byteLength,
    sha256_bytes: sha256,
    adapter_name: 'PdfSanitizingAdapter',
    page_count: extracted.pageCount,
    sanitized_zero_width_count: extracted.zeroWidthCount,
    hidden_text_detected: extracted.hiddenTextDetected,
    security_flags: extracted.securityFlags,
    statement_detected: statementDetected,
    synthesized_fields: synthesizedFields,
  };

  const payload: Record<string, unknown> = {
    document_type: statementDetected ? 'FINANCIAL_STATEMENT' : 'INVOICE',
    vendor_name: vendorName,
    document_id: documentId,
    date,
    currency,
    line_items: lineItems,
    subtotal: finalSubtotal,
    tax_amount: taxAmount,
    grand_total: finalGrandTotal,
    raw_text: rawText,
    _file_meta: fileMeta,
  };

  return { payload, fileMeta };
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function parseCsvToPayload(
  bytes: Uint8Array,
  filename: string,
  sha256: string
): { payload: Record<string, unknown>; fileMeta: ApiFileMetadata } {
  const text = new TextDecoder('utf-8').decode(bytes);
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const headers = rawLines.length > 0 ? parseCsvLine(rawLines[0]!).map((h) => h.toLowerCase()) : [];
  const dataLines = rawLines.slice(1);

  let vendorName = '';
  let documentId = '';
  let date = new Date().toISOString().slice(0, 10);
  let currency = 'INR';
  let taxSum = 0;

  const lineItems: Array<Record<string, unknown>> = [];
  const isolatedRows: Array<{
    row_number: number;
    raw_values: Record<string, unknown>;
    reason: string;
  }> = [];

  dataLines.forEach((line, index) => {
    const cols = parseCsvLine(line);
    const row: Record<string, string> = {};
    headers.forEach((h, i) => {
      row[h] = cols[i] ?? '';
    });

    if (!vendorName && (row['vendor_name'] || row['vendor'] || row['merchant'])) {
      vendorName = row['vendor_name'] || row['vendor'] || row['merchant'] || '';
    }
    if (!documentId && (row['document_id'] || row['batch_id'] || row['invoice_id'])) {
      documentId = row['document_id'] || row['batch_id'] || row['invoice_id'] || '';
    }
    if (row['date'] || row['transaction_date']) {
      date = row['date'] || row['transaction_date'] || date;
    }
    if (row['currency']) {
      currency = row['currency'];
    }

    const qtyRaw = row['qty'] || '1';
    const unitPriceRaw = row['unit_price'] || row['amount'] || row['debit'] || row['credit'] || '';
    const amountRaw = row['amount'] || row['debit'] || row['credit'] || unitPriceRaw;

    const parsedQty = parseNumericValue(qtyRaw);
    const parsedPrice = parseNumericValue(unitPriceRaw);
    const parsedAmount = parseNumericValue(amountRaw);

    if (parsedQty === null || parsedPrice === null || parsedAmount === null || parsedQty <= 0) {
      isolatedRows.push({
        row_number: index + 2,
        raw_values: row,
        reason: 'Row failed numeric or positive-quantity validation and was isolated.',
      });
      return;
    }

    const rowTax = parseNumericValue(row['tax_amount'] || '0') ?? 0;
    taxSum = roundCurrency(taxSum + rowTax);

    // Preserve raw formatted strings when present so RESILIX visibly heals currency/number drift
    lineItems.push({
      id: row['item_id'] || row['id'] || `ROW-${index + 1}`,
      description: row['description'] || row['narration'] || `CSV Row ${index + 1}`,
      qty: row['qty'] ? row['qty'] : 1,
      unit_price: unitPriceRaw,
      amount: amountRaw,
    });
  });

  const synthesizedFields: string[] = [];
  if (!vendorName) {
    vendorName = filename.replace(/\.csv$/i, '').replace(/[_-]+/g, ' ').trim() || 'CSV Batch Statement';
    synthesizedFields.push('vendor_name');
  }
  if (!documentId) {
    documentId = `CSV-${sha256.slice(0, 10).toUpperCase()}`;
    synthesizedFields.push('document_id');
  }

  const rawSubtotal = roundCurrency(
    lineItems.reduce((sum, item) => sum + (parseNumericValue(item['amount']) ?? 0), 0)
  );

  const fileMeta: ApiFileMetadata = {
    format: 'csv',
    filename,
    mime_type: 'text/csv',
    size_bytes: bytes.byteLength,
    sha256_bytes: sha256,
    adapter_name: 'CsvBatchLedgerAdapter',
    row_count: dataLines.length,
    valid_row_count: lineItems.length,
    isolated_rows: isolatedRows,
    synthesized_fields: synthesizedFields,
  };

  const payload: Record<string, unknown> = {
    document_type: 'FINANCIAL_STATEMENT',
    vendor_name: vendorName,
    document_id: documentId,
    date,
    currency,
    line_items: lineItems,
    subtotal: rawSubtotal,
    tax_amount: taxSum,
    grand_total: roundCurrency(rawSubtotal + taxSum),
    _file_meta: fileMeta,
  };

  return { payload, fileMeta };
}

function parseJsonToPayload(
  bytes: Uint8Array,
  filename: string,
  sha256: string
): { payload: Record<string, unknown>; fileMeta: ApiFileMetadata } {
  const text = new TextDecoder('utf-8').decode(bytes);
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Uploaded JSON file must contain a top-level JSON object.');
  }

  const fileMeta: ApiFileMetadata = {
    format: 'json',
    filename,
    mime_type: 'application/json',
    size_bytes: bytes.byteLength,
    sha256_bytes: sha256,
    adapter_name: 'JsonWebhookFileAdapter',
  };

  return {
    payload: {
      ...(parsed as Record<string, unknown>),
      _file_meta: fileMeta,
    },
    fileMeta,
  };
}

function parseImageToPayload(
  bytes: Uint8Array,
  filename: string,
  mimeType: string,
  sha256: string
): { payload: Record<string, unknown>; fileMeta: ApiFileMetadata } {
  const fileMeta: ApiFileMetadata = {
    format: 'image',
    filename,
    mime_type: mimeType || 'image/png',
    size_bytes: bytes.byteLength,
    sha256_bytes: sha256,
    adapter_name: 'ImageReceiptOcrAdapter',
    ocr_engine: 'browser-deterministic-fallback',
    synthesized_fields: ['vendor_name', 'document_id'],
  };

  return {
    payload: {
      document_type: 'RECEIPT',
      vendor_name: filename.replace(/\.(png|jpe?g)$/i, '').replace(/[_-]+/g, ' ') || 'Scanned Receipt',
      document_id: `IMG-${sha256.slice(0, 10).toUpperCase()}`,
      date: new Date().toISOString().slice(0, 10),
      currency: 'INR',
      line_items: [
        {
          id: 'OCR-1',
          description: `Scanned receipt image (${filename})`,
          qty: 1,
          unit_price: 1000,
          amount: 1000,
        },
      ],
      subtotal: 1000,
      tax_amount: 0,
      grand_total: 1000,
      _file_meta: fileMeta,
    },
    fileMeta,
  };
}

// ---------------------------------------------------------------------------
// Metrics Aggregation
// ---------------------------------------------------------------------------

function computeMetricsSummary(state: StaticWorkspaceState): ApiMetricsSummary {
  const now = Date.now();
  const oneHourAgo = now - 3_600_000;
  const oneDayAgo = now - 86_400_000;

  const statusCounts: Record<EventStatus, number> = {
    QUEUED: 0,
    VALIDATING: 0,
    PROCESSING: 0,
    HEALING: 0,
    SUCCEEDED: 0,
    DLQ_EXHAUSTED: 0,
    QUARANTINED: 0,
  };

  let throughput1h = 0;
  let throughput24h = 0;
  let firstPassSucceeded = 0;
  let healedSucceeded = 0;
  let healingAttempted = 0;
  const latencies: number[] = [];

  const healedEventIds = new Set(
    state.auditLogs.filter((l) => l.toState === 'HEALING').map((l) => l.eventId)
  );

  const eventLatencyMap = new Map<string, number>();
  for (const log of state.auditLogs) {
    eventLatencyMap.set(log.eventId, (eventLatencyMap.get(log.eventId) ?? 0) + (log.latencyMs || 0));
  }

  for (const ev of state.events) {
    if (ev.status in statusCounts) {
      statusCounts[ev.status] += 1;
    }
    const ts = Date.parse(ev.createdAt);
    if (ts >= oneHourAgo) throughput1h += 1;
    if (ts >= oneDayAgo) throughput24h += 1;

    const wasHealed = healedEventIds.has(ev.id);
    if (wasHealed) healingAttempted += 1;
    if (ev.status === 'SUCCEEDED') {
      if (wasHealed) {
        healedSucceeded += 1;
      } else if (ev.attemptCount === 0) {
        firstPassSucceeded += 1;
      }
    }

    const totalLat = eventLatencyMap.get(ev.id);
    if (typeof totalLat === 'number' && totalLat > 0) {
      latencies.push(totalLat);
    }
  }

  latencies.sort((a, b) => a - b);
  const avgLatency =
    latencies.length > 0
      ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length)
      : 0;
  const p95Latency =
    latencies.length > 0 ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))]! : 0;

  const totalEvents = state.events.length;
  const openDlqDepth = state.dlqRecords.filter((d) => !d.replayedAt).length;

  // Hourly time-series buckets from stored events
  const bucketMap = new Map<string, ApiTimeSeriesBucket>();
  for (const ev of state.events) {
    const dt = new Date(ev.createdAt);
    const label = `${String(dt.getHours()).padStart(2, '0')}:00`;
    const bucket = bucketMap.get(label) ?? {
      bucket: label,
      SUCCEEDED: 0,
      HEALING: 0,
      DLQ_EXHAUSTED: 0,
      QUARANTINED: 0,
      QUEUED: 0,
    };
    if (ev.status === 'SUCCEEDED' && healedEventIds.has(ev.id)) {
      bucket.HEALING += 1;
    } else if (ev.status === 'SUCCEEDED') {
      bucket.SUCCEEDED += 1;
    } else if (ev.status === 'DLQ_EXHAUSTED') {
      bucket.DLQ_EXHAUSTED += 1;
    } else if (ev.status === 'QUARANTINED') {
      bucket.QUARANTINED += 1;
    } else {
      bucket.QUEUED += 1;
    }
    bucketMap.set(label, bucket);
  }

  // Retry distribution buckets
  const retryMap = new Map<number, { count: number; totalLatency: number }>();
  for (const ev of state.events) {
    const entry = retryMap.get(ev.attemptCount) ?? { count: 0, totalLatency: 0 };
    entry.count += 1;
    entry.totalLatency += eventLatencyMap.get(ev.id) ?? 18;
    retryMap.set(ev.attemptCount, entry);
  }

  const retryDistribution: ApiRetryBucket[] = Array.from(retryMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([attempts, stats]) => ({
      attempts: attempts === 0 ? 'Attempt 1 (0 retries)' : `${attempts} ${attempts === 1 ? 'retry' : 'retries'}`,
      count: stats.count,
      avg_latency_ms: Math.round(stats.totalLatency / Math.max(1, stats.count)),
    }));

  return {
    total_events: totalEvents,
    throughput_last_1h: throughput1h,
    throughput_last_24h: throughput24h,
    status_counts: statusCounts,
    first_pass_success_rate_pct:
      totalEvents > 0 ? Math.round((firstPassSucceeded / totalEvents) * 1000) / 10 : 0,
    avg_processing_latency_ms: avgLatency,
    p95_processing_latency_ms: p95Latency,
    healing_recovery_rate_pct:
      healingAttempted > 0 ? Math.round((healedSucceeded / healingAttempted) * 1000) / 10 : 0,
    healed_succeeded_count: healedSucceeded,
    healing_attempted_count: healingAttempted,
    dlq_depth: openDlqDepth,
    quarantined_count: statusCounts.QUARANTINED,
    time_series: Array.from(bucketMap.values()),
    retry_distribution: retryDistribution,
    generated_at: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Unified Static-Host Request Router
// ---------------------------------------------------------------------------

function readHeader(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  const h = new Headers(headers);
  return h.get(name);
}

function safeJsonParse(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new Error(`${label} must be a JSON object.`);
  } catch (err) {
    throw new Error(
      err instanceof Error ? `${label}: ${err.message}` : `Invalid JSON in ${label}.`
    );
  }
}

export async function handleStaticApiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const parsedUrl = new URL(url, 'http://resilix.local');
  const pathname = parsedUrl.pathname;
  const searchParams = parsedUrl.searchParams;

  // 1. GET /health
  if (pathname === '/health' && method === 'GET') {
    const health: ApiHealthResponse = {
      status: 'ok',
      timestamp: new Date().toISOString(),
      security: {
        api_key_enforced: false,
        rate_limit_max: 120,
        rate_limit_window_ms: 60_000,
      },
      dependencies: {
        postgres: { ok: true, latencyMs: 1 },
        redis: { ok: true, latencyMs: 1, mode: 'browser_static_spa' },
      },
    };
    return health as unknown as T;
  }

  const state = loadState();

  // 2. GET /api/v1/metrics/summary
  if (pathname === '/api/v1/metrics/summary' && method === 'GET') {
    return computeMetricsSummary(state) as unknown as T;
  }

  // 3. GET /api/v1/events
  if (pathname === '/api/v1/events' && method === 'GET') {
    const statusFilter = searchParams.get('status');
    const sourceFilter = searchParams.get('source_system')?.trim().toLowerCase();
    const keyFilter = searchParams.get('idempotency_key')?.trim().toLowerCase();
    const limit = Math.min(100, Math.max(1, Number(searchParams.get('limit') ?? 25) || 25));
    const offset = Math.max(0, Number(searchParams.get('offset') ?? 0) || 0);

    const filtered = state.events.filter((ev) => {
      if (statusFilter && (EVENT_STATUSES as readonly string[]).includes(statusFilter)) {
        if (ev.status !== statusFilter) return false;
      }
      if (sourceFilter && !ev.sourceSystem.toLowerCase().includes(sourceFilter)) {
        return false;
      }
      if (keyFilter && !ev.idempotencyKey.toLowerCase().includes(keyFilter)) {
        return false;
      }
      return true;
    });

    const page = filtered.slice(offset, offset + limit);
    return {
      items: page,
      pagination: {
        total: filtered.length,
        limit,
        offset,
        has_more: offset + page.length < filtered.length,
      },
    } as unknown as T;
  }

  // 4. GET /api/v1/events/:id
  const eventDetailMatch = pathname.match(/^\/api\/v1\/events\/([^/]+)$/);
  if (eventDetailMatch && method === 'GET') {
    const eventId = eventDetailMatch[1]!;
    const event = state.events.find((e) => e.id === eventId);
    if (!event) {
      throw new Error(`Event ${eventId} not found`);
    }
    const auditLogs = state.auditLogs.filter((l) => l.eventId === eventId);
    const dlqRecords = state.dlqRecords.filter((d) => d.eventId === eventId);
    const traceSpans = event.traceId ? state.traceSpans[event.traceId] ?? [] : [];
    return {
      event,
      audit_logs: auditLogs,
      dead_letter_records: dlqRecords,
      trace_spans: traceSpans,
    } as unknown as T;
  }

  // 5. POST /api/v1/events/ingest
  if (pathname === '/api/v1/events/ingest' && method === 'POST') {
    const rawBody = safeJsonParse(init?.body, 'Ingestion request body');
    const parsed = IngestEventRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      throw new Error(firstIssue?.message ?? 'Invalid ingestion event payload');
    }

    const { source_system, event_type, payload, max_attempts } = parsed.data;
    const canonical = canonicalize(payload);
    const payloadHash = await sha256Hex(canonical);
    const headerKey = readHeader(init?.headers, 'Idempotency-Key')?.trim();
    const idempotencyKey = headerKey || `sha256:${payloadHash}`;

    const existing = state.events.find((e) => e.idempotencyKey === idempotencyKey);
    if (existing) {
      const replayRes: ApiIngestResponse = {
        event_id: existing.id,
        idempotency_key: existing.idempotencyKey,
        payload_hash: existing.payloadHash,
        trace_id: existing.traceId,
        status: existing.status,
        idempotent_replay: true,
        delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
        received_at: existing.createdAt,
      };
      return replayRes as unknown as T;
    }

    const nowIso = new Date().toISOString();
    const t0 = Date.now();
    const traceId = generateHex(32);
    const rootSpanId = generateHex(16);
    const eventId = generateUuid();

    const newEvent: ApiIngestionEvent = {
      id: eventId,
      idempotencyKey,
      sourceSystem: source_system,
      eventType: event_type,
      payloadHash,
      sanitizedPayload: sanitizePayloadForStorage(payload),
      rawPayloadEncrypted: `enc:v1:${payloadHash.slice(0, 16)}`,
      status: 'QUEUED',
      attemptCount: 0,
      maxAttempts: max_attempts ?? 3,
      traceId,
      lastErrorCode: null,
      lastErrorReason: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    state.events.unshift(newEvent);
    state.auditLogs.push(
      buildAuditLog(eventId, null, 'QUEUED', 'api-gateway', 4, {
        trace_id: traceId,
        source_system,
        event_type,
        initial_payload: structuredClone(newEvent.sanitizedPayload),
      })
    );
    state.traceSpans[traceId] = [
      {
        traceId,
        spanId: rootSpanId,
        parentSpanId: null,
        name: 'http.ingest',
        service: 'resilix-api',
        startTimeMs: t0,
        endTimeMs: t0 + 16,
        durationMs: 16,
        status: 'OK',
        attributes: {
          'resilix.service': 'resilix-api',
          'resilix.source_system': source_system,
          'resilix.event_type': event_type,
        },
      },
    ];

    processEventStateMachine(state, newEvent, traceId, rootSpanId, t0);
    saveState(state);

    const response: ApiIngestResponse = {
      event_id: newEvent.id,
      idempotency_key: newEvent.idempotencyKey,
      payload_hash: newEvent.payloadHash,
      trace_id: traceId,
      status: newEvent.status,
      idempotent_replay: false,
      delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
      received_at: nowIso,
    };
    return response as unknown as T;
  }

  // 6. POST /api/v1/files/ingest
  if (pathname === '/api/v1/files/ingest' && method === 'POST') {
    if (!(init?.body instanceof FormData)) {
      throw new Error('Expected multipart FormData body for file ingestion');
    }
    const fileEntry = init.body.get('file');
    if (!(fileEntry instanceof File)) {
      throw new Error('Missing file upload in multipart request');
    }

    const arrayBuffer = await fileEntry.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    const sha256 = await sha256Hex(bytes);
    const lowerName = fileEntry.name.toLowerCase();
    const mime = fileEntry.type.toLowerCase();

    let sourceSystem = String(init.body.get('source_system') ?? '').trim();
    let eventType = 'document.upload';
    let parsedDoc: { payload: Record<string, unknown>; fileMeta: ApiFileMetadata };

    if (lowerName.endsWith('.pdf') || mime === 'application/pdf') {
      parsedDoc = parsePdfToPayload(bytes, fileEntry.name, sha256);
      sourceSystem = sourceSystem || 'file-upload-pdf';
      eventType = 'document.pdf.ingested';
    } else if (lowerName.endsWith('.csv') || mime === 'text/csv') {
      parsedDoc = parseCsvToPayload(bytes, fileEntry.name, sha256);
      sourceSystem = sourceSystem || 'file-upload-csv';
      eventType = 'ledger.csv.batch_ingested';
    } else if (lowerName.endsWith('.json') || mime === 'application/json') {
      parsedDoc = parseJsonToPayload(bytes, fileEntry.name, sha256);
      sourceSystem = sourceSystem || 'file-upload-json';
      eventType = 'webhook.json.file_ingested';
    } else if (
      lowerName.endsWith('.png') ||
      lowerName.endsWith('.jpg') ||
      lowerName.endsWith('.jpeg') ||
      mime.startsWith('image/')
    ) {
      parsedDoc = parseImageToPayload(bytes, fileEntry.name, mime, sha256);
      sourceSystem = sourceSystem || 'file-upload-image';
      eventType = 'receipt.image.ocr_ingested';
    } else {
      throw new Error(`Unsupported file format "${fileEntry.name}". Allowed: PDF, CSV, JSON, PNG, JPG.`);
    }

    const formIdemKey = String(init.body.get('idempotency_key') ?? '').trim();
    const headerIdemKey = readHeader(init?.headers, 'Idempotency-Key')?.trim() ?? '';
    const idempotencyKey = headerIdemKey || formIdemKey || `file:sha256:${sha256}`;
    const maxAttemptsRaw = Number(init.body.get('max_attempts') ?? 3);
    const maxAttempts = Number.isFinite(maxAttemptsRaw)
      ? Math.min(3, Math.max(1, Math.floor(maxAttemptsRaw)))
      : 3;

    const existing = state.events.find((e) => e.idempotencyKey === idempotencyKey);
    if (existing) {
      const replayRes: ApiFileIngestResponse = {
        event_id: existing.id,
        idempotency_key: existing.idempotencyKey,
        payload_hash: existing.payloadHash,
        trace_id: existing.traceId,
        status: existing.status,
        idempotent_replay: true,
        delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
        received_at: existing.createdAt,
        file_meta: parsedDoc.fileMeta,
      };
      return replayRes as unknown as T;
    }

    const nowIso = new Date().toISOString();
    const t0 = Date.now();
    const traceId = generateHex(32);
    const rootSpanId = generateHex(16);
    const eventId = generateUuid();

    const newEvent: ApiIngestionEvent = {
      id: eventId,
      idempotencyKey,
      sourceSystem,
      eventType,
      payloadHash: sha256,
      sanitizedPayload: sanitizePayloadForStorage(parsedDoc.payload),
      rawPayloadEncrypted: `enc:v1:${sha256.slice(0, 16)}`,
      status: 'QUEUED',
      attemptCount: 0,
      maxAttempts,
      traceId,
      lastErrorCode: null,
      lastErrorReason: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    state.events.unshift(newEvent);
    state.auditLogs.push(
      buildAuditLog(eventId, null, 'QUEUED', 'api-gateway', 5, {
        trace_id: traceId,
        filename: fileEntry.name,
        format: parsedDoc.fileMeta.format,
        initial_payload: structuredClone(newEvent.sanitizedPayload),
      })
    );
    state.traceSpans[traceId] = [
      {
        traceId,
        spanId: rootSpanId,
        parentSpanId: null,
        name: 'http.file_ingest',
        service: 'resilix-api',
        startTimeMs: t0,
        endTimeMs: t0 + 16,
        durationMs: 16,
        status: 'OK',
        attributes: {
          'resilix.service': 'resilix-api',
          'resilix.filename': fileEntry.name,
          'resilix.format': parsedDoc.fileMeta.format,
        },
      },
    ];

    processEventStateMachine(state, newEvent, traceId, rootSpanId, t0);
    saveState(state);

    const fileRes: ApiFileIngestResponse = {
      event_id: newEvent.id,
      idempotency_key: newEvent.idempotencyKey,
      payload_hash: newEvent.payloadHash,
      trace_id: traceId,
      status: newEvent.status,
      idempotent_replay: false,
      delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
      received_at: nowIso,
      file_meta: parsedDoc.fileMeta,
    };
    return fileRes as unknown as T;
  }

  // 7. GET /api/v1/dlq
  if (pathname === '/api/v1/dlq' && method === 'GET') {
    const includeReplayed = searchParams.get('include_replayed') === 'true';
    const limit = Math.min(100, Math.max(1, Number(searchParams.get('limit') ?? 50) || 50));
    const offset = Math.max(0, Number(searchParams.get('offset') ?? 0) || 0);

    const items: ApiDeadLetterItem[] = [];
    for (const dlq of state.dlqRecords) {
      if (!includeReplayed && dlq.replayedAt) continue;
      const event = state.events.find((e) => e.id === dlq.eventId);
      if (event) {
        items.push({ dlq, event });
      }
    }

    const page = items.slice(offset, offset + limit);
    return {
      items: page,
      pagination: {
        total: items.length,
        limit,
        offset,
        has_more: offset + page.length < items.length,
      },
    } as unknown as T;
  }

  // 8. PATCH /api/v1/dlq/:id/payload
  const dlqPatchMatch = pathname.match(/^\/api\/v1\/dlq\/([^/]+)\/payload$/);
  if (dlqPatchMatch && method === 'PATCH') {
    const dlqId = dlqPatchMatch[1]!;
    const rawBody = safeJsonParse(init?.body, 'DLQ patch request body');
    const parsed = PatchDlqPayloadSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? 'Invalid DLQ patch payload');
    }

    const dlq = state.dlqRecords.find((d) => d.id === dlqId);
    if (!dlq) throw new Error(`DLQ record ${dlqId} not found`);
    const event = state.events.find((e) => e.id === dlq.eventId);
    if (!event) throw new Error(`Associated event ${dlq.eventId} not found`);

    event.sanitizedPayload = sanitizePayloadForStorage(parsed.data.payload);
    event.updatedAt = new Date().toISOString();
    dlq.resolvedBy = parsed.data.resolved_by ?? 'operator-console';

    state.auditLogs.push(
      buildAuditLog(event.id, event.status, event.status, 'dlq-workbench', 3, {
        action: 'PAYLOAD_PATCHED',
        resolved_by: dlq.resolvedBy,
      })
    );

    saveState(state);
    return { dlq, event } as unknown as T;
  }

  // 9. POST /api/v1/dlq/:id/replay
  const dlqReplayMatch = pathname.match(/^\/api\/v1\/dlq\/([^/]+)\/replay$/);
  if (dlqReplayMatch && method === 'POST') {
    const dlqId = dlqReplayMatch[1]!;
    const rawBody = safeJsonParse(init?.body, 'DLQ replay request body');
    const dlq = state.dlqRecords.find((d) => d.id === dlqId);
    if (!dlq) throw new Error(`DLQ record ${dlqId} not found`);
    const event = state.events.find((e) => e.id === dlq.eventId);
    if (!event) throw new Error(`Associated event ${dlq.eventId} not found`);

    dlq.replayedAt = new Date().toISOString();
    dlq.resolvedBy =
      typeof rawBody?.resolved_by === 'string' ? rawBody.resolved_by : 'operator-console';

    const previousStatus = event.status;
    event.status = 'QUEUED';
    event.attemptCount = 0;
    event.maxAttempts =
      typeof rawBody?.max_attempts === 'number' ? rawBody.max_attempts : event.maxAttempts;
    event.lastErrorCode = null;
    event.lastErrorReason = null;

    const traceId = event.traceId ?? generateHex(32);
    event.traceId = traceId;
    const rootSpanId = generateHex(16);
    const t0 = Date.now();

    state.auditLogs.push(
      buildAuditLog(event.id, previousStatus, 'QUEUED', 'dlq-replay', 4, {
        dlq_id: dlqId,
        resolved_by: dlq.resolvedBy,
      })
    );

    processEventStateMachine(state, event, traceId, rootSpanId, t0);
    saveState(state);

    return {
      replayed: true,
      dlq_id: dlq.id,
      event_id: event.id,
      status: event.status,
    } as unknown as T;
  }

  // 10. POST /api/v1/dlq/bulk-replay
  if (pathname === '/api/v1/dlq/bulk-replay' && method === 'POST') {
    const rawBody = safeJsonParse(init?.body, 'DLQ bulk replay request body');
    const dlqIds: string[] = Array.isArray(rawBody?.dlq_ids) ? (rawBody.dlq_ids as string[]) : [];
    const results: Array<{ dlq_id: string; event_id?: string; status: string }> = [];

    for (const id of dlqIds) {
      const dlq = state.dlqRecords.find((d) => d.id === id);
      const event = dlq ? state.events.find((e) => e.id === dlq.eventId) : undefined;
      if (!dlq || !event) {
        results.push({ dlq_id: id, status: 'NOT_FOUND' });
        continue;
      }
      dlq.replayedAt = new Date().toISOString();
      dlq.resolvedBy =
        typeof rawBody?.resolved_by === 'string' ? rawBody.resolved_by : 'operator-console';
      event.status = 'QUEUED';
      event.attemptCount = 0;
      const traceId = event.traceId ?? generateHex(32);
      event.traceId = traceId;
      processEventStateMachine(state, event, traceId, generateHex(16), Date.now());
      results.push({ dlq_id: id, event_id: event.id, status: event.status });
    }

    saveState(state);
    return {
      replayed_count: results.filter((r) => r.status !== 'NOT_FOUND').length,
      results,
    } as unknown as T;
  }

  // 11. POST /api/v1/admin/reset
  if (pathname === '/api/v1/admin/reset' && method === 'POST') {
    const rawBody = safeJsonParse(init?.body, 'Workspace reset request body');
    const parsed = ResetWorkspaceRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new Error('Explicit confirmation "CLEAR_ALL_DATA" is required to reset workspace.');
    }

    const deleted = {
      events: state.events.length,
      audit_logs: state.auditLogs.length,
      dlq_records: state.dlqRecords.length,
    };

    saveState(emptyState());

    const res: ApiResetWorkspaceResponse = {
      cleared: true,
      deleted,
      cleared_at: new Date().toISOString(),
    };
    return res as unknown as T;
  }

  throw new Error(`Unsupported static-mode endpoint: ${method} ${pathname}`);
}
