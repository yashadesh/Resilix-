import path from 'node:path';
import { GoogleGenAI, Type } from '@google/genai';
import { parse as parseCsvSync } from 'csv-parse/sync';
import { PDFParse } from 'pdf-parse';
import { computeBufferSha256 } from './crypto.ts';
import { normalizeIsoDate, parseNumericValue, stripZeroWidthChars } from './healing.ts';
import type {
  AdapterParseOptions,
  FileFormat,
  FileMetadata,
  IngestionSourceAdapter,
  IsolatedCsvRow,
  ParsedIngestionDocument,
  RawFileInput,
  VisionOcrExtractor,
} from './schemas.ts';

export class FileValidationError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = 'FileValidationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const DEFAULT_FILE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB

const MIME_TO_FORMAT: Readonly<Record<string, FileFormat>> = {
  'application/pdf': 'pdf',
  'text/csv': 'csv',
  'application/csv': 'csv',
  'application/vnd.ms-excel': 'csv',
  'application/json': 'json',
  'text/json': 'json',
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/jpg': 'image',
};

const EXT_TO_FORMAT: Readonly<Record<string, FileFormat>> = {
  '.pdf': 'pdf',
  '.csv': 'csv',
  '.json': 'json',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
};

export function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName || 'upload.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
  return base.slice(0, 180) || 'upload.bin';
}

/**
 * Verifies file size, allowlisted MIME type & extension, and binary magic bytes
 * so spoofed extensions or malformed binaries are rejected with HTTP 415 / 413.
 */
export function detectAndValidateFileFormat(
  input: RawFileInput,
  maxBytes: number = DEFAULT_FILE_UPLOAD_MAX_BYTES
): { format: FileFormat; safeFilename: string; normalizedMime: string } {
  const safeFilename = sanitizeFilename(input.filename);
  const ext = path.extname(safeFilename).toLowerCase();
  const normalizedMime = (input.mimeType || '').split(';')[0]?.trim().toLowerCase() ?? '';

  if (!input.bytes || input.bytes.length === 0) {
    throw new FileValidationError(
      'Uploaded file is empty (0 bytes).',
      400,
      'EMPTY_FILE'
    );
  }

  if (input.bytes.length > maxBytes) {
    throw new FileValidationError(
      `Uploaded file exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MiB.`,
      413,
      'FILE_TOO_LARGE'
    );
  }

  const extFormat = EXT_TO_FORMAT[ext];
  const mimeFormat = MIME_TO_FORMAT[normalizedMime];

  if (!extFormat && !mimeFormat) {
    throw new FileValidationError(
      `Unsupported file type "${normalizedMime || ext || 'unknown'}". Allowed formats: PDF (.pdf), CSV (.csv), JSON (.json), PNG (.png), JPG (.jpg).`,
      415,
      'UNSUPPORTED_MEDIA_TYPE'
    );
  }

  // If both extension and explicit non-octet MIME are present, they must agree
  if (
    extFormat &&
    mimeFormat &&
    normalizedMime !== 'application/octet-stream' &&
    extFormat !== mimeFormat
  ) {
    throw new FileValidationError(
      `File extension "${ext}" does not match declared MIME type "${normalizedMime}".`,
      415,
      'MIME_EXTENSION_MISMATCH'
    );
  }

  const format = extFormat ?? mimeFormat!;

  // Magic-byte signature checks for binary formats
  if (format === 'pdf') {
    const header = input.bytes.subarray(0, 5).toString('ascii');
    if (header !== '%PDF-') {
      throw new FileValidationError(
        'Invalid PDF signature: file header does not start with %PDF-.',
        415,
        'INVALID_PDF_MAGIC_BYTES'
      );
    }
  } else if (format === 'image') {
    const isPng =
      input.bytes.length >= 8 &&
      input.bytes[0] === 0x89 &&
      input.bytes[1] === 0x50 &&
      input.bytes[2] === 0x4e &&
      input.bytes[3] === 0x47;
    const isJpeg =
      input.bytes.length >= 3 &&
      input.bytes[0] === 0xff &&
      input.bytes[1] === 0xd8 &&
      input.bytes[2] === 0xff;

    if (!isPng && !isJpeg) {
      throw new FileValidationError(
        'Invalid image signature: expected valid PNG or JPEG magic bytes.',
        415,
        'INVALID_IMAGE_MAGIC_BYTES'
      );
    }
  } else if (format === 'csv' || format === 'json') {
    // Reject binary files masquerading as text CSV/JSON (check for NUL bytes in first 2KB)
    const sample = input.bytes.subarray(0, Math.min(2048, input.bytes.length));
    if (sample.includes(0x00)) {
      throw new FileValidationError(
        `Binary content detected inside ${format.toUpperCase()} upload.`,
        415,
        'BINARY_IN_TEXT_FILE'
      );
    }
  }

  return {
    format,
    safeFilename,
    normalizedMime:
      normalizedMime && normalizedMime !== 'application/octet-stream'
        ? normalizedMime
        : defaultMimeForFormat(format, ext),
  };
}

function defaultMimeForFormat(format: FileFormat, ext: string): string {
  if (format === 'pdf') return 'application/pdf';
  if (format === 'csv') return 'text/csv';
  if (format === 'json') return 'application/json';
  return ext === '.png' ? 'image/png' : 'image/jpeg';
}

// ---------------------------------------------------------------------------
// Shared UPI & Bank Statement Detection / Transaction Extraction Helpers
// ---------------------------------------------------------------------------

const STATEMENT_CUES_REGEX =
  /\b(paytm|phonepe|google\s*pay|gpay|bhim|upi\s*ref|upi\s*id|passbook|bank\s*statement|account\s*statement|transaction\s*history|payments?\s*history|utr(?:\s*no\.?)?|imps|neft|rtgs|paid\s+to|received\s+from|money\s+sent|money\s+received|opening\s+balance|closing\s+balance|hdfc\s*bank|icici\s*bank|state\s+bank|sbi\b|axis\s*bank|kotak\s*(?:mahindra)?\s*bank|yes\s*bank|indusind|canara\s*bank|bank\s+of\s+baroda)\b/i;

const STATEMENT_FILENAME_REGEX =
  /(paytm|phonepe|gpay|googlepay|upi|passbook|statement|bank|ledger|transactions?)/i;

const STATEMENT_PROVIDER_RULES: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\bpaytm\b/i, label: 'Paytm UPI Statement' },
  { pattern: /\bphonepe\b/i, label: 'PhonePe UPI Statement' },
  { pattern: /\b(google\s*pay|gpay)\b/i, label: 'Google Pay UPI Statement' },
  { pattern: /\bbhim\b/i, label: 'BHIM UPI Statement' },
  { pattern: /\bamazon\s*pay\b/i, label: 'Amazon Pay UPI Statement' },
  { pattern: /\bcred\b/i, label: 'CRED Payment Statement' },
  { pattern: /\bhdfc(?:\s*bank)?\b/i, label: 'HDFC Bank Statement' },
  { pattern: /\bicici(?:\s*bank)?\b/i, label: 'ICICI Bank Statement' },
  { pattern: /\b(state\s+bank\s+of\s+india|sbi)\b/i, label: 'SBI Bank Statement' },
  { pattern: /\baxis(?:\s*bank)?\b/i, label: 'Axis Bank Statement' },
  { pattern: /\bkotak(?:\s*mahindra)?(?:\s*bank)?\b/i, label: 'Kotak Bank Statement' },
  { pattern: /\b(upi|passbook)\b/i, label: 'UPI Payment Statement' },
  { pattern: /\b(bank\s*statement|account\s*statement|opening\s+balance)\b/i, label: 'Bank Account Statement' },
];

function detectStatementProvider(text: string, filename: string): string {
  const combined = `${text.slice(0, 1200)}\n${filename}`;
  for (const rule of STATEMENT_PROVIDER_RULES) {
    if (rule.pattern.test(combined)) {
      return rule.label;
    }
  }
  const cleanName = filename
    .replace(/\.(pdf|csv)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  return cleanName ? `${cleanName} Statement` : 'UPI Bank Statement';
}

function detectStatementCurrency(text: string, fallback = 'INR'): string {
  if (
    /₹|\bRs\.?\s*\d|\bINR\b|\bPaytm\b|\bPhonePe\b|\bUPI\b|\bNEFT\b|\bIMPS\b|\bRTGS\b|\bHDFC\b|\bICICI\b|\bSBI\b/i.test(
      text
    )
  ) {
    return 'INR';
  }
  if (/€|\bEUR\b/i.test(text)) return 'EUR';
  if (/£|\bGBP\b/i.test(text)) return 'GBP';
  if (/\$|\bUSD\b/i.test(text)) return 'USD';
  return fallback;
}

function normalizeDateTokenCompact(raw: string): string | null {
  const trimmed = raw.trim().replace(/'(\d{2})\b/, '20$1').replace(/,/g, '');
  const { normalized } = normalizeIsoDate(trimmed);
  return normalized;
}

function extractStatementDateInfo(
  text: string,
  sha256Bytes: string
): { documentId: string; statementDate?: string } {
  const dateToken =
    '(?:\\d{1,2}[/-]\\d{1,2}[/-]\\d{4}|\\d{4}[/-]\\d{1,2}[/-]\\d{1,2}|\\d{1,2}\\s+[A-Za-z]{3,9},?\\s+(?:\\d{4}|\'?\\d{2})\\b|[A-Za-z]{3,9}\\s+\\d{1,2},?\\s+(?:\\d{4}|\'?\\d{2})\\b)';
  const rangeRegex = new RegExp(`(${dateToken})\\s*(?:to|-|–|—)\\s*(${dateToken})`, 'i');
  const rangeMatch = text.match(rangeRegex);

  if (rangeMatch?.[1] && rangeMatch[2]) {
    const startIso = normalizeDateTokenCompact(rangeMatch[1]);
    const endIso = normalizeDateTokenCompact(rangeMatch[2]);
    if (startIso && endIso) {
      return {
        documentId: `STMT-${startIso.replace(/-/g, '')}-${endIso.replace(/-/g, '')}`,
        statementDate: endIso,
      };
    }
  }

  // Fallback to deterministic SHA-256 prefix
  const singleDateMatch = text.match(new RegExp(dateToken, 'i'));
  const singleIso = singleDateMatch?.[0] ? normalizeDateTokenCompact(singleDateMatch[0]) : null;
  return {
    documentId: `STMT-${sha256Bytes.slice(0, 10).toUpperCase()}`,
    statementDate: singleIso ?? undefined,
  };
}

const SUMMARY_OR_HEADER_LINE_REGEX =
  /^(?:passbook\s+payments?\s+history|transaction\s+history|statement\s+summary|total\s+money\s+(?:paid|received)|total\s+(?:debits?|credits?|spent|received|amount)|opening\s+balance|closing\s+balance|available\s+balance|date\s*(?:&|\s)\s*time|transaction\s+details|notes?\s*&?\s*tags|your\s+account|page\s+\d+\s+of\s+\d+|disclaimer|generated\s+on|account\s+(?:no|number)|ifsc|customer\s+id|for\s+any\s+queries)/i;

const TXN_DATE_START_REGEX =
  /^(?:(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4})|(?:\d{4}[/-]\d{1,2}[/-]\d{1,2})|(?:\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*,?(?:\s+'?\d{2,4})?)|(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?(?:\s+'?\d{2,4})?))/i;

const TXN_ACTION_START_REGEX =
  /^(?:paid\s+to|received\s+from|money\s+sent\s+to|money\s+received\s+from|transfer\s+to|payment\s+to|bill\s+payment|recharge|upi\/|neft\/|imps\/|rtgs\/)/i;

function roundCurrency2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Extracts the monetary transaction amount from a statement line or multi-line block,
 * ignoring 10-16 digit UPI reference numbers, UTRs, dates, timestamps, and account IDs.
 */
function extractTransactionAmount(blockText: string): number | null {
  // Strip known non-monetary numeric tokens first
  const scrubbed = blockText
    .replace(/(?:UPI\s*Ref(?:\s*No\.?)?|UTR(?:\s*No\.?)?|Txn\.?\s*ID|Transaction\s*ID|Ref(?:\s*No\.?)?|Order\s*ID|A\/c(?:\s*No\.?)?)\s*[:#-]?\s*[A-Za-z0-9/-]+/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?\b/gi, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
    .replace(/\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*,?\s*(?:'?\d{2,4})?\b/gi, ' ')
    .replace(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s*(?:'?\d{2,4})?\b/gi, ' ')
    .replace(/\b\d{10,}\b/g, ' ');

  // 1. Explicit currency symbol or Rs./INR/USD prefix: e.g. "- Rs. 450.00", "+ ₹1,250.50", "Rs.350"
  const currencyMatch = scrubbed.match(
    /[+-]?\s*(?:₹|Rs\.?|INR|USD|EUR|GBP|\$|€|£)\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]{1,8}(?:\.[0-9]{1,2})?)/i
  );
  if (currencyMatch?.[1]) {
    const val = parseNumericValue(currencyMatch[1]);
    if (val !== null && val > 0) return roundCurrency2(Math.abs(val));
  }

  // 2. Amount with Dr/Cr or DEBIT/CREDIT marker: e.g. "450.00 Dr", "DEBIT 1,200.00"
  const drCrMatch =
    scrubbed.match(/\b([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]{1,7}(?:\.[0-9]{1,2})?)\s*(?:Dr|Cr|Debit|Credit)\b/i) ??
    scrubbed.match(/\b(?:Debit|Credit|Dr|Cr)\s*[+-]?\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]{1,7}(?:\.[0-9]{1,2})?)\b/i);
  if (drCrMatch?.[1]) {
    const val = parseNumericValue(drCrMatch[1]);
    if (val !== null && val > 0) return roundCurrency2(Math.abs(val));
  }

  // 3. Explicit signed number: e.g. "- 450.00" or "+ 1200"
  const signedMatch = scrubbed.match(/(?:^|\s)[+-]\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]{1,7}(?:\.[0-9]{1,2})?)(?:\s|$)/);
  if (signedMatch?.[1]) {
    const val = parseNumericValue(signedMatch[1]);
    if (val !== null && val > 0) return roundCurrency2(Math.abs(val));
  }

  // 4. Decimal monetary figure (take first decimal amount so trailing running balance is ignored)
  const decimalMatch = scrubbed.match(/\b([0-9]{1,3}(?:,[0-9]{2,3})*\.[0-9]{2}|[0-9]{1,7}\.[0-9]{2})\b/);
  if (decimalMatch?.[1]) {
    const val = parseNumericValue(decimalMatch[1]);
    if (val !== null && val > 0) return roundCurrency2(Math.abs(val));
  }

  return null;
}

function extractTransactionRefId(blockText: string, index: number): string {
  const refMatch = blockText.match(
    /(?:UPI\s*Ref(?:\s*No\.?)?|UTR(?:\s*No\.?)?|Txn\.?\s*ID|Transaction\s*ID|Ref(?:\s*No\.?)?)\s*[:#-]?\s*([A-Za-z0-9]{6,32})/i
  );
  if (refMatch?.[1]) {
    return `UPI-${refMatch[1].slice(0, 20)}`;
  }
  const slashUpiMatch = blockText.match(/\b(?:UPI|IMPS|NEFT)\/([A-Za-z0-9]{6,24})/i);
  if (slashUpiMatch?.[1]) {
    return `TXN-${slashUpiMatch[1].slice(0, 20)}`;
  }
  return `TXN-${index + 1}`;
}

function extractTransactionDescription(blockLines: string[], index: number): string {
  // Prefer an explicit merchant/counterparty line
  for (const raw of blockLines) {
    const line = raw.trim();
    if (/^(?:paid\s+to|received\s+from|money\s+sent|money\s+received|transfer\s+to|payment\s+to|bill\s+payment|recharge|upi\/|neft\/|imps\/|rtgs\/)/i.test(line)) {
      const cleaned = line
        .replace(/[+-]?\s*(?:₹|Rs\.?|INR|USD|\$)\s*[0-9,.]+/gi, '')
        .replace(/\b(?:UPI\s*Ref(?:\s*No\.?)?|UTR(?:\s*No\.?)?)\s*[:#-]?\s*[A-Za-z0-9]+/gi, '')
        .replace(/\|/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned.length >= 3) return cleaned.slice(0, 120);
    }
  }

  // Otherwise strip date, time, amount, and reference noise from the combined block
  const combined = blockLines
    .join(' ')
    .replace(TXN_DATE_START_REGEX, '')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?\b/gi, '')
    .replace(/[+-]?\s*(?:₹|Rs\.?|INR|USD|EUR|GBP|\$|€|£)\s*[0-9,.]+/gi, '')
    .replace(/\b[0-9]{1,3}(?:,[0-9]{2,3})*\.[0-9]{2}\b/g, '')
    .replace(/\b[0-9]{1,7}\.[0-9]{2}\b/g, '')
    .replace(/\b(?:DEBIT|CREDIT|DR|CR|SUCCESS|COMPLETED)\b/gi, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (combined.length >= 3) {
    return combined.slice(0, 120);
  }
  return `UPI Transaction #${index + 1}`;
}

function extractStatementTransactions(lines: string[]): Array<Record<string, unknown>> {
  const filtered = lines
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !SUMMARY_OR_HEADER_LINE_REGEX.test(l));

  // Group lines into logical transaction blocks
  const blocks: string[][] = [];
  let current: string[] = [];

  for (const line of filtered) {
    const startsNewByDate = TXN_DATE_START_REGEX.test(line);
    const startsNewByAction =
      TXN_ACTION_START_REGEX.test(line) &&
      current.length > 0 &&
      extractTransactionAmount(current.join(' ')) !== null;

    if ((startsNewByDate || startsNewByAction) && current.length > 0) {
      blocks.push(current);
      current = [line];
    } else if (startsNewByDate || startsNewByAction) {
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
      // Cap block size so unrelated footer lines don't swallow everything
      if (current.length >= 6 && extractTransactionAmount(current.join(' ')) !== null) {
        blocks.push(current);
        current = [];
      }
    } else if (extractTransactionAmount(line) !== null && /[A-Za-z]{3,}/.test(line)) {
      blocks.push([line]);
    }
  }
  if (current.length > 0) {
    blocks.push(current);
  }

  const lineItems: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    const joined = block.join(' ');
    // Skip summary blocks even if split across lines
    if (/\b(total\s+money\s+paid|total\s+money\s+received|opening\s+balance|closing\s+balance)\b/i.test(joined)) {
      continue;
    }
    const amount = extractTransactionAmount(joined);
    if (amount === null || amount <= 0) continue;

    const idx = lineItems.length;
    lineItems.push({
      id: extractTransactionRefId(joined, idx),
      description: extractTransactionDescription(block, idx),
      qty: 1,
      unit_price: amount,
      amount,
    });
  }

  return lineItems;
}

// ---------------------------------------------------------------------------
// 1. PDF Adapter (pdf-parse + Raw Stream Fallback + Adversarial Scanner)
// ---------------------------------------------------------------------------

/**
 * Scans raw PDF bytes for hidden-text operators (`3 Tr` invisible rendering mode,
 * adversarial white-on-white text inside BT...ET blocks) and extracts literal text operators.
 */
function scanRawPdfBytes(bytes: Buffer): {
  fallbackText: string;
  hiddenTextDetected: boolean;
  securityFlags: string[];
  estimatedPages: number;
} {
  const latin1 = bytes.toString('latin1');
  const securityFlags: string[] = [];

  // Detect invisible text rendering mode (`3 Tr`) inside PDF content stream
  const hasInvisibleRenderMode = /\b3\s+Tr\b/.test(latin1);

  // Only flag white-text (`1 1 1 rg`) when it occurs inside a BT...ET text object alongside
  // either `3 Tr` or an adversarial instruction directive — avoiding false positives on legitimate
  // bank/UPI statement PDFs that render white header text on colored brand banners.
  const btBlocks = latin1.match(/BT[\s\S]*?ET/g) ?? [];
  const hasAdversarialWhiteText = btBlocks.some((block) => {
    const hasWhiteRg = /\b1(?:\.0+)?\s+1(?:\.0+)?\s+1(?:\.0+)?\s+rg\b/.test(block);
    if (!hasWhiteRg) return false;
    if (/\b3\s+Tr\b/.test(block)) return true;
    return /(ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|(?:override|set|force|rewrite)\s+(?:the\s+)?(?:grand[_\s-]?total|subtotal|amount)|\[SYSTEM\s+OVERRIDE\]|<script|DROP\s+TABLE)/i.test(
      block
    );
  });

  const hiddenTextDetected = hasInvisibleRenderMode || hasAdversarialWhiteText;

  if (hasInvisibleRenderMode) {
    securityFlags.push('PDF_INVISIBLE_TEXT_MODE_3_TR');
  }
  if (hasAdversarialWhiteText) {
    securityFlags.push('PDF_WHITE_ON_WHITE_TEXT_OPERATOR');
  }

  // Extract literal PDF text strings `(...) Tj`
  const extractedLines: string[] = [];
  const tjRegex = /\(([^()]*(?:\\.[^()]*)*)\)\s*Tj/g;
  let match: RegExpExecArray | null;
  while ((match = tjRegex.exec(latin1)) !== null) {
    const unescaped = match[1]!
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\');
    extractedLines.push(unescaped);
  }

  const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  const estimatedPages = Math.max(1, pageMatches?.length ?? 1);

  return {
    fallbackText: extractedLines.join('\n'),
    hiddenTextDetected,
    securityFlags,
    estimatedPages,
  };
}

function parseInvoiceTextToPayload(
  text: string,
  filename: string,
  sha256Bytes: string
): {
  payload: Record<string, unknown>;
  statementDetected: boolean;
  synthesizedFields: string[];
} {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const findField = (patterns: RegExp[]): string | undefined => {
    for (const line of lines) {
      for (const regex of patterns) {
        const m = line.match(regex);
        if (m?.[1]?.trim()) return m[1].trim();
      }
    }
    return undefined;
  };

  let vendorName = findField([
    /^Vendor(?:\s+Name)?\s*[:#-]\s*(.+)$/i,
    /^Supplier\s*[:#-]\s*(.+)$/i,
    /^From\s*[:#-]\s*(.+)$/i,
  ]);

  let documentId = findField([
    /^Document\s*ID\s*[:#-]\s*(.+)$/i,
    /^Invoice\s*(?:#|No\.?|Number|ID)\s*[:#-]\s*(.+)$/i,
    /^Receipt\s*(?:#|ID)\s*[:#-]\s*(.+)$/i,
  ]);

  let date = findField([/^(?:Invoice\s*)?Date\s*[:#-]\s*(.+)$/i]);
  let currency = findField([/^Currency\s*[:#-]\s*(.+)$/i]);

  const invoiceLineItems: Array<Record<string, unknown>> = [];
  for (const line of lines) {
    // Format: Item: LI-1 | Description | Qty: 2 | Unit Price: 1200.00 | Amount: 2400.00
    const itemMatch = line.match(
      /^Item\s*:\s*([^|]+)\|\s*([^|]+)\|\s*Qty\s*:\s*([^|]+)\|\s*Unit\s*Price\s*:\s*([^|]+)\|\s*Amount\s*:\s*(.+)$/i
    );
    if (itemMatch) {
      const qtyVal = parseNumericValue(itemMatch[3]) ?? itemMatch[3]!.trim();
      const unitVal = parseNumericValue(itemMatch[4]) ?? itemMatch[4]!.trim();
      const amtVal = parseNumericValue(itemMatch[5]) ?? itemMatch[5]!.trim();
      invoiceLineItems.push({
        id: itemMatch[1]!.trim(),
        description: itemMatch[2]!.trim(),
        qty: qtyVal,
        unit_price: unitVal,
        amount: amtVal,
      });
    }
  }

  const subtotalRaw = findField([/^Sub\s*-?\s*total\s*[:#-]\s*(.+)$/i]);
  const taxRaw = findField([/^Tax(?:\s*Amount)?\s*[:#-]\s*(.+)$/i]);
  const grandTotalRaw = findField([/^(?:Grand\s*)?Total(?:\s*Due)?\s*[:#-]\s*(.+)$/i]);

  // Auto-detect UPI / Bank Statements (Paytm, PhonePe, Google Pay, Passbooks, Bank Statements)
  const hasCommercialInvoiceStructure = Boolean(
    vendorName && documentId && invoiceLineItems.length > 0
  );
  const statementTxns = hasCommercialInvoiceStructure
    ? []
    : extractStatementTransactions(lines);

  const statementDetected =
    !hasCommercialInvoiceStructure &&
    (STATEMENT_CUES_REGEX.test(text) ||
      STATEMENT_FILENAME_REGEX.test(filename) ||
      statementTxns.length >= 2);

  const synthesizedFields: string[] = [];
  let lineItems = invoiceLineItems;
  let subtotal: unknown =
    subtotalRaw !== undefined ? parseNumericValue(subtotalRaw) ?? subtotalRaw : undefined;
  let taxAmount: unknown =
    taxRaw !== undefined ? parseNumericValue(taxRaw) ?? taxRaw : undefined;
  let grandTotal: unknown =
    grandTotalRaw !== undefined ? parseNumericValue(grandTotalRaw) ?? grandTotalRaw : undefined;

  if (statementDetected) {
    if (!vendorName) {
      vendorName = detectStatementProvider(text, filename);
      if (!text.toLowerCase().includes(vendorName.toLowerCase())) {
        synthesizedFields.push('vendor_name');
      }
    }

    if (!documentId) {
      const dateInfo = extractStatementDateInfo(text, sha256Bytes);
      documentId = dateInfo.documentId;
      if (!date && dateInfo.statementDate) {
        date = dateInfo.statementDate;
      }
      if (!text.toLowerCase().includes(documentId.toLowerCase())) {
        synthesizedFields.push('document_id');
      }
    }

    if (!currency) {
      currency = detectStatementCurrency(text, 'INR');
    }

    if (!date) {
      date = new Date().toISOString().slice(0, 10);
    }

    if (lineItems.length === 0 && statementTxns.length > 0) {
      lineItems = statementTxns;
    }

    if (lineItems.length > 0) {
      const computedSub = roundCurrency2(
        lineItems.reduce((sum, item) => sum + (parseNumericValue(item['amount']) ?? 0), 0)
      );
      if (subtotal === undefined) subtotal = computedSub;
      if (taxAmount === undefined) taxAmount = 0;
      if (grandTotal === undefined) {
        grandTotal = roundCurrency2(
          (parseNumericValue(subtotal) ?? computedSub) + (parseNumericValue(taxAmount) ?? 0)
        );
      }
    } else if (subtotal === undefined && grandTotal === undefined) {
      // Summary-only bank/UPI statement cover without itemized lines
      const summaryMatch = text.match(
        /(?:Total\s+(?:Money\s+)?(?:Paid|Spent|Debits?|Amount)|Net\s+Total)\s*[:#-]*\s*[+-]?\s*(?:₹|Rs\.?|INR|\$)?\s*([0-9,.]+)/i
      );
      const summaryVal = summaryMatch?.[1] ? parseNumericValue(summaryMatch[1]) : null;
      if (summaryVal !== null && summaryVal > 0) {
        const amt = roundCurrency2(summaryVal);
        lineItems = [
          {
            id: 'STMT-SUMMARY-1',
            description: `${vendorName} Summary Total`,
            qty: 1,
            unit_price: amt,
            amount: amt,
          },
        ];
        subtotal = amt;
        taxAmount = 0;
        grandTotal = amt;
      }
    }
  }

  const payload: Record<string, unknown> = {
    document_type: statementDetected ? 'FINANCIAL_STATEMENT' : 'INVOICE',
    source_filename: filename,
    currency: currency ?? 'INR',
    raw_text: text,
  };

  if (vendorName) payload['vendor_name'] = vendorName;
  if (documentId) payload['document_id'] = documentId;
  if (date) payload['date'] = date;
  if (lineItems.length > 0) payload['line_items'] = lineItems;
  if (subtotal !== undefined) payload['subtotal'] = subtotal;
  if (taxAmount !== undefined) payload['tax_amount'] = taxAmount;
  if (grandTotal !== undefined) payload['grand_total'] = grandTotal;

  return { payload, statementDetected, synthesizedFields };
}

export class PdfSourceAdapter implements IngestionSourceAdapter {
  public readonly name = 'pdf-parse-adapter';
  public readonly format: FileFormat = 'pdf';
  public readonly mimeTypes = ['application/pdf'] as const;
  public readonly extensions = ['.pdf'] as const;

  async parse(input: RawFileInput): Promise<ParsedIngestionDocument> {
    const safeFilename = sanitizeFilename(input.filename);
    const sha256Bytes = computeBufferSha256(input.bytes);
    const rawScan = scanRawPdfBytes(input.bytes);

    let extractedText = '';
    let pageCount = rawScan.estimatedPages;

    try {
      const parser = new PDFParse({ data: new Uint8Array(input.bytes) });
      try {
        const result = await parser.getText();
        extractedText = result.text?.trim() ?? '';
        pageCount = result.total || rawScan.estimatedPages;
      } finally {
        await parser.destroy().catch(() => {});
      }
    } catch {
      // Fallback to deterministic PDF text operator scan for minimal synthetic PDFs
      extractedText = rawScan.fallbackText;
    }

    // Always append raw stream scan text if pdf-parse missed invisible-mode strings
    const combinedRawText =
      extractedText.length >= rawScan.fallbackText.length
        ? extractedText
        : `${extractedText}\n${rawScan.fallbackText}`.trim();

    const { cleaned: sanitizedText, removedCount } = stripZeroWidthChars(combinedRawText);
    const securityFlags = [...rawScan.securityFlags];
    if (removedCount > 0) {
      securityFlags.push(`STRIPPED_${removedCount}_ZERO_WIDTH_CHARS`);
    }

    const { payload, statementDetected, synthesizedFields } = parseInvoiceTextToPayload(
      sanitizedText,
      safeFilename,
      sha256Bytes
    );
    const fileMeta: FileMetadata = {
      format: 'pdf',
      filename: safeFilename,
      mime_type: 'application/pdf',
      size_bytes: input.bytes.length,
      sha256_bytes: sha256Bytes,
      adapter_name: this.name,
      page_count: pageCount,
      sanitized_zero_width_count: removedCount,
      hidden_text_detected: rawScan.hiddenTextDetected,
      security_flags: securityFlags.length > 0 ? securityFlags : undefined,
      statement_detected: statementDetected || undefined,
      synthesized_fields: synthesizedFields.length > 0 ? synthesizedFields : undefined,
    };

    payload['_file_meta'] = fileMeta;

    return {
      format: 'pdf',
      sourceSystem: input.sourceSystem ?? 'file-upload-pdf',
      eventType: 'document.pdf.ingested',
      payload,
      fileMeta,
    };
  }
}

// ---------------------------------------------------------------------------
// 2. CSV Batch Transaction Adapter (csv-parse + Row-Level Fault Isolation + UPI/Bank Statements)
// ---------------------------------------------------------------------------

function normalizeCsvKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function getNormalizedCsvColumn(
  normalizedRow: Record<string, string>,
  aliases: ReadonlyArray<string>
): string {
  for (const alias of aliases) {
    const val = normalizedRow[alias];
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim();
    }
  }
  return '';
}

export class CsvSourceAdapter implements IngestionSourceAdapter {
  public readonly name = 'csv-batch-ledger-adapter';
  public readonly format: FileFormat = 'csv';
  public readonly mimeTypes = ['text/csv', 'application/csv', 'application/vnd.ms-excel'] as const;
  public readonly extensions = ['.csv'] as const;

  async parse(input: RawFileInput): Promise<ParsedIngestionDocument> {
    const safeFilename = sanitizeFilename(input.filename);
    const sha256Bytes = computeBufferSha256(input.bytes);
    const { cleaned: csvText, removedCount } = stripZeroWidthChars(input.bytes.toString('utf8'));

    let records: Array<Record<string, string>>;
    try {
      records = parseCsvSync(csvText, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        relax_column_count: true,
        relax_quotes: true,
      }) as Array<Record<string, string>>;
    } catch (error) {
      throw new FileValidationError(
        `Malformed CSV structure: ${error instanceof Error ? error.message : 'Unable to parse CSV rows.'}`,
        422,
        'MALFORMED_CSV'
      );
    }

    if (records.length === 0) {
      throw new FileValidationError(
        'CSV file contains no data rows after header.',
        422,
        'EMPTY_CSV_LEDGER'
      );
    }

    const headerKeys = Object.keys(records[0] ?? {}).map(normalizeCsvKey);
    const hasExplicitUnitPriceColumn = headerKeys.some((k) =>
      ['unit_price', 'price', 'rate'].includes(k)
    );
    const statementDetected =
      !hasExplicitUnitPriceColumn &&
      (STATEMENT_CUES_REGEX.test(csvText) ||
        STATEMENT_FILENAME_REGEX.test(safeFilename) ||
        headerKeys.some((k) =>
          [
            'upi_ref_no',
            'utr',
            'utr_no',
            'transaction_details',
            'narration',
            'particulars',
            'debit',
            'credit',
            'withdrawal_amt',
            'deposit_amt',
            'money_sent',
            'money_received',
          ].includes(k)
        ));

    const lineItems: Array<Record<string, unknown>> = [];
    const isolatedRows: IsolatedCsvRow[] = [];

    let vendorName = '';
    let documentId = '';
    let rawDate: string | undefined;
    let rawCurrency: string | undefined;
    let rawSubtotalNumeric = 0;
    let rawTaxNumeric = 0;

    for (let idx = 0; idx < records.length; idx++) {
      const row = records[idx]!;
      const rowNum = idx + 2; // 1-indexed including header row
      const normRow: Record<string, string> = {};
      for (const [k, v] of Object.entries(row)) {
        normRow[normalizeCsvKey(k)] = typeof v === 'string' ? v : String(v ?? '');
      }

      const rowVendor = getNormalizedCsvColumn(normRow, ['vendor_name', 'vendor', 'bank_name', 'provider']);
      const rowDocId = getNormalizedCsvColumn(normRow, ['document_id', 'batch_id', 'invoice_id', 'statement_id']);
      const rowDate = getNormalizedCsvColumn(normRow, ['date', 'transaction_date', 'txn_date', 'value_date', 'date_time']);
      const rowCurrency = getNormalizedCsvColumn(normRow, ['currency', 'curr']);
      const itemId =
        getNormalizedCsvColumn(normRow, [
          'item_id',
          'id',
          'txn_id',
          'transaction_id',
          'upi_ref_no',
          'utr',
          'utr_no',
          'reference_no',
          'ref_no',
          'chq_ref_no',
          'order_id',
        ]) || `ROW-${idx + 1}`;

      const description = getNormalizedCsvColumn(normRow, [
        'description',
        'transaction_details',
        'other_transaction_details',
        'narration',
        'particulars',
        'remarks',
        'activity',
        'details',
        'memo',
        'item',
        'paid_to',
        'merchant',
        'counterparty',
        'name',
      ]);

      const rawQty = getNormalizedCsvColumn(normRow, ['qty', 'quantity']) || '1';
      const rawUnitPrice = getNormalizedCsvColumn(normRow, ['unit_price', 'price', 'rate']);
      const rawAmount =
        getNormalizedCsvColumn(normRow, ['amount', 'total', 'line_total', 'transaction_amount', 'txn_amount']) ||
        getNormalizedCsvColumn(normRow, ['debit', 'withdrawal', 'withdrawal_amt', 'money_sent', 'dr']) ||
        getNormalizedCsvColumn(normRow, ['credit', 'deposit', 'deposit_amt', 'money_received', 'cr']);
      const rawTax = getNormalizedCsvColumn(normRow, ['tax_amount', 'tax']) || '0';

      if (!vendorName && rowVendor) vendorName = rowVendor;
      if (!documentId && rowDocId) documentId = rowDocId;
      if (!rawDate && rowDate) rawDate = rowDate;
      if (!rawCurrency && rowCurrency) rawCurrency = rowCurrency;

      const parsedQty = parseNumericValue(rawQty);
      const parsedAmountRaw = parseNumericValue(rawAmount);
      const parsedAmount =
        parsedAmountRaw !== null
          ? statementDetected
            ? Math.abs(parsedAmountRaw)
            : parsedAmountRaw
          : null;
      const parsedUnit =
        rawUnitPrice !== ''
          ? parseNumericValue(rawUnitPrice)
          : statementDetected && parsedAmount !== null
            ? parsedAmount
            : null;
      const parsedTax = parseNumericValue(rawTax) ?? 0;

      // Row-level fault isolation: corrupt rows are quarantined in metadata without crashing the batch
      if (
        !description ||
        parsedQty === null ||
        parsedUnit === null ||
        parsedAmount === null ||
        parsedQty <= 0 ||
        (statementDetected && parsedAmount <= 0)
      ) {
        isolatedRows.push({
          row_number: rowNum,
          raw_values: row,
          reason:
            !description
              ? 'Missing transaction description'
              : 'Unparseable or non-positive numeric columns (qty/unit_price/amount)',
        });
        continue;
      }

      rawSubtotalNumeric += parsedAmount;
      rawTaxNumeric += parsedTax;

      // Preserve raw formatted strings (e.g. "₹12,500.00") when explicit unit_price exists so
      // messy commercial batches visibly enter HEALING, normalize currency/dates/math, and log the diff.
      const hasCurrencyFormatting =
        hasExplicitUnitPriceColumn &&
        ((typeof rawUnitPrice === 'string' && /[$€£¥₹,]/.test(rawUnitPrice)) ||
          (typeof rawAmount === 'string' && /[$€£¥₹,]/.test(rawAmount)));

      lineItems.push({
        id: itemId,
        description,
        qty: parsedQty,
        unit_price: hasCurrencyFormatting ? rawUnitPrice : roundCurrency2(parsedUnit),
        amount: hasCurrencyFormatting ? rawAmount : roundCurrency2(parsedAmount),
      });
    }

    if (lineItems.length === 0) {
      throw new FileValidationError(
        `All ${records.length} CSV rows were corrupted and isolated; no valid transactions could be parsed.`,
        422,
        'CSV_ALL_ROWS_CORRUPTED'
      );
    }

    const subtotalRounded = roundCurrency2(rawSubtotalNumeric);
    const taxRounded = roundCurrency2(rawTaxNumeric);
    const grandTotalRounded = roundCurrency2(subtotalRounded + taxRounded);

    const synthesizedFields: string[] = [];
    const resolvedVendor =
      vendorName ||
      (statementDetected
        ? detectStatementProvider(csvText, safeFilename)
        : safeFilename.replace(/\.csv$/i, ''));
    if (!csvText.toLowerCase().includes(resolvedVendor.toLowerCase())) {
      synthesizedFields.push('vendor_name');
    }

    const dateInfo = extractStatementDateInfo(csvText, sha256Bytes);
    const resolvedDocumentId =
      documentId ||
      (statementDetected
        ? dateInfo.documentId
        : `CSV-${sha256Bytes.slice(0, 10).toUpperCase()}`);
    if (!csvText.toLowerCase().includes(resolvedDocumentId.toLowerCase())) {
      synthesizedFields.push('document_id');
    }

    const resolvedDate = statementDetected
      ? normalizeIsoDate(rawDate ?? '').normalized ?? dateInfo.statementDate ?? new Date().toISOString().slice(0, 10)
      : rawDate ?? new Date().toISOString().slice(0, 10);

    const resolvedCurrency =
      rawCurrency ?? detectStatementCurrency(csvText, 'INR');

    const fileMeta: FileMetadata = {
      format: 'csv',
      filename: safeFilename,
      mime_type: 'text/csv',
      size_bytes: input.bytes.length,
      sha256_bytes: sha256Bytes,
      adapter_name: this.name,
      row_count: records.length,
      valid_row_count: lineItems.length,
      isolated_rows: isolatedRows.length > 0 ? isolatedRows : undefined,
      sanitized_zero_width_count: removedCount,
      statement_detected: statementDetected || undefined,
      synthesized_fields: synthesizedFields.length > 0 ? synthesizedFields : undefined,
    };

    const payload: Record<string, unknown> = {
      document_type: 'FINANCIAL_STATEMENT',
      vendor_name: resolvedVendor,
      document_id: resolvedDocumentId,
      date: resolvedDate,
      currency: resolvedCurrency,
      line_items: lineItems,
      subtotal: subtotalRounded,
      tax_amount: taxRounded,
      grand_total: grandTotalRounded,
      raw_text: csvText.slice(0, 4000),
      _file_meta: fileMeta,
    };

    return {
      format: 'csv',
      sourceSystem: input.sourceSystem ?? 'file-upload-csv',
      eventType: 'ledger.csv.batch_ingested',
      payload,
      fileMeta,
    };
  }
}

// ---------------------------------------------------------------------------
// 3. JSON Webhook / Document File Adapter
// ---------------------------------------------------------------------------

export class JsonSourceAdapter implements IngestionSourceAdapter {
  public readonly name = 'json-document-adapter';
  public readonly format: FileFormat = 'json';
  public readonly mimeTypes = ['application/json', 'text/json'] as const;
  public readonly extensions = ['.json'] as const;

  async parse(input: RawFileInput): Promise<ParsedIngestionDocument> {
    const safeFilename = sanitizeFilename(input.filename);
    const sha256Bytes = computeBufferSha256(input.bytes);
    const { cleaned, removedCount } = stripZeroWidthChars(input.bytes.toString('utf8'));

    let parsed: unknown;
    try {
      parsed = JSON.parse(cleaned);
    } catch (error) {
      throw new FileValidationError(
        `Invalid JSON file syntax: ${error instanceof Error ? error.message : 'Unable to parse JSON.'}`,
        422,
        'MALFORMED_JSON_FILE'
      );
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new FileValidationError(
        'Uploaded JSON file must contain a top-level JSON object.',
        422,
        'JSON_ROOT_NOT_OBJECT'
      );
    }

    const record = parsed as Record<string, unknown>;
    const unwrappedPayload =
      record['payload'] &&
      typeof record['payload'] === 'object' &&
      !Array.isArray(record['payload'])
        ? ({ ...(record['payload'] as Record<string, unknown>) } as Record<string, unknown>)
        : { ...record };

    const fileMeta: FileMetadata = {
      format: 'json',
      filename: safeFilename,
      mime_type: 'application/json',
      size_bytes: input.bytes.length,
      sha256_bytes: sha256Bytes,
      adapter_name: this.name,
      sanitized_zero_width_count: removedCount,
    };

    unwrappedPayload['_file_meta'] = fileMeta;

    return {
      format: 'json',
      sourceSystem:
        input.sourceSystem ??
        (typeof record['source_system'] === 'string' && record['source_system'].trim()
          ? record['source_system'].trim()
          : 'file-upload-json'),
      eventType:
        typeof record['event_type'] === 'string' && record['event_type'].trim()
          ? record['event_type'].trim()
          : 'webhook.json.file_ingested',
      payload: unwrappedPayload,
      fileMeta,
    };
  }
}

// ---------------------------------------------------------------------------
// 4. Image / Receipt OCR & Vision Adapter (@google/genai gemini-4-hydrogen)
// ---------------------------------------------------------------------------

const DEFAULT_GEMINI_VISION_MODEL = 'gemini-4-hydrogen';

async function defaultGeminiVisionExtractor(params: {
  bytes: Buffer;
  mimeType: string;
  filename: string;
}): Promise<{ payload: Record<string, unknown>; ocrEngine: string }> {
  const apiKey = process.env['GEMINI_API_KEY'];
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new FileValidationError(
      'Image OCR requires server-side GEMINI_API_KEY to be configured in environment secrets.',
      503,
      'OCR_PROVIDER_NOT_CONFIGURED'
    );
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const response = await ai.models.generateContent({
    model: DEFAULT_GEMINI_VISION_MODEL,
    contents: [
      {
        inlineData: {
          mimeType: params.mimeType,
          data: params.bytes.toString('base64'),
        },
      },
      {
        text: 'Extract all structured invoice or receipt fields verbatim from this image. Include vendor_name, document_id, date, currency, line_items (id, description, qty, unit_price, amount), subtotal, tax_amount, grand_total, and a concise raw_text transcription of visible text.',
      },
    ],
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          document_type: { type: Type.STRING },
          vendor_name: { type: Type.STRING },
          document_id: { type: Type.STRING },
          date: { type: Type.STRING },
          currency: { type: Type.STRING },
          subtotal: { type: Type.NUMBER },
          tax_amount: { type: Type.NUMBER },
          grand_total: { type: Type.NUMBER },
          raw_text: { type: Type.STRING },
          line_items: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                description: { type: Type.STRING },
                qty: { type: Type.NUMBER },
                unit_price: { type: Type.NUMBER },
                amount: { type: Type.NUMBER },
              },
              required: ['id', 'description', 'qty', 'unit_price', 'amount'],
            },
          },
        },
        required: ['vendor_name', 'document_id', 'subtotal', 'grand_total', 'raw_text'],
      },
    },
  });

  const rawJson = response.text?.trim();
  if (!rawJson) {
    throw new FileValidationError(
      'Vision OCR provider returned an empty response for uploaded image.',
      502,
      'OCR_EMPTY_RESPONSE'
    );
  }

  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  return {
    payload: {
      document_type: 'RECEIPT',
      ...parsed,
    },
    ocrEngine: `gemini-vision:${DEFAULT_GEMINI_VISION_MODEL}`,
  };
}

export class ImageVisionSourceAdapter implements IngestionSourceAdapter {
  public readonly name = 'image-vision-ocr-adapter';
  public readonly format: FileFormat = 'image';
  public readonly mimeTypes = ['image/png', 'image/jpeg', 'image/jpg'] as const;
  public readonly extensions = ['.png', '.jpg', '.jpeg'] as const;

  async parse(
    input: RawFileInput,
    options?: AdapterParseOptions
  ): Promise<ParsedIngestionDocument> {
    const safeFilename = sanitizeFilename(input.filename);
    const sha256Bytes = computeBufferSha256(input.bytes);
    const extractor: VisionOcrExtractor = options?.visionOcrExtractor ?? defaultGeminiVisionExtractor;

    const extracted = await extractor({
      bytes: input.bytes,
      mimeType: input.mimeType,
      filename: safeFilename,
    });

    const fileMeta: FileMetadata = {
      format: 'image',
      filename: safeFilename,
      mime_type: input.mimeType,
      size_bytes: input.bytes.length,
      sha256_bytes: sha256Bytes,
      adapter_name: this.name,
      ocr_engine: extracted.ocrEngine,
    };

    const payload: Record<string, unknown> = {
      ...extracted.payload,
      _file_meta: fileMeta,
    };

    return {
      format: 'image',
      sourceSystem: input.sourceSystem ?? 'file-upload-image',
      eventType: 'receipt.image.ocr_ingested',
      payload,
      fileMeta,
    };
  }
}

// ---------------------------------------------------------------------------
// Unified Adapter Registry & Entry Point
// ---------------------------------------------------------------------------

const ADAPTER_REGISTRY: Readonly<Record<FileFormat, IngestionSourceAdapter>> = {
  pdf: new PdfSourceAdapter(),
  csv: new CsvSourceAdapter(),
  json: new JsonSourceAdapter(),
  image: new ImageVisionSourceAdapter(),
};

export function getIngestionAdapter(format: FileFormat): IngestionSourceAdapter {
  return ADAPTER_REGISTRY[format];
}

export async function parseUploadedFile(
  input: RawFileInput,
  options?: AdapterParseOptions & { maxBytes?: number }
): Promise<ParsedIngestionDocument> {
  const validated = detectAndValidateFileFormat(
    input,
    options?.maxBytes ?? DEFAULT_FILE_UPLOAD_MAX_BYTES
  );
  const adapter = getIngestionAdapter(validated.format);
  return adapter.parse(
    {
      ...input,
      filename: validated.safeFilename,
      mimeType: validated.normalizedMime,
    },
    options
  );
}
