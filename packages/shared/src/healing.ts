import type { DiagnosticIssue, ErrorClassification, NormalizedLineItem } from './schemas.ts';

const MATH_EPSILON = 0.01;

const CURRENCY_SYMBOL_MAP: Readonly<Record<string, string>> = {
  '₹': 'INR',
  INR: 'INR',
  RS: 'INR',
  'RS.': 'INR',
  Rs: 'INR',
  'Rs.': 'INR',
  RUPEE: 'INR',
  RUPEES: 'INR',
  '₹INR': 'INR',
  'INR₹': 'INR',
  $: 'USD',
  US$: 'USD',
  USD: 'USD',
  '€': 'EUR',
  EUR: 'EUR',
  '£': 'GBP',
  GBP: 'GBP',
  '¥': 'JPY',
  JPY: 'JPY',
  CAD: 'CAD',
  AUD: 'AUD',
};

const ZERO_WIDTH_REGEX = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;

export function stripZeroWidthChars(text: string): {
  cleaned: string;
  removedCount: number;
} {
  let removedCount = 0;
  const cleaned = text.replace(ZERO_WIDTH_REGEX, () => {
    removedCount += 1;
    return '';
  });
  return { cleaned, removedCount };
}

const SECURITY_THREAT_RULES: ReadonlyArray<{
  code: string;
  pattern: RegExp;
  reason: string;
}> = [
  {
    code: 'SECURITY_PROMPT_INJECTION',
    pattern: /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
    reason: 'Adversarial instruction-override directive detected in ingestion payload.',
  },
  {
    code: 'SECURITY_TOTAL_TAMPERING_DIRECTIVE',
    pattern: /(override|set|force|rewrite)\s+(the\s+)?(grand[_\s-]?total|subtotal|amount)\s+(to|as)\s*[$€£¥₹]?\s*\d/i,
    reason: 'Adversarial financial total-override directive detected in untrusted document.',
  },
  {
    code: 'SECURITY_SYSTEM_SPOOFING',
    pattern: /(<\|im_start\|>|\[SYSTEM\s+OVERRIDE\]|###\s*SYSTEM\s*PROMPT)/i,
    reason: 'Synthetic system delimiter detected in untrusted document payload.',
  },
  {
    code: 'SECURITY_SQL_OR_XSS_INJECTION',
    pattern: /(<script[\s>]|javascript:|;\s*DROP\s+TABLE\b|UNION\s+ALL\s+SELECT\b)/i,
    reason: 'Executable script or SQL injection payload detected in ingestion event.',
  },
];

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function parseNumericValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const cleaned = value
      .trim()
      .replace(/^(?:Rs\.?|INR|USD|EUR|GBP)\s*/i, '')
      .replace(/[$€£¥₹,\s]/g, '');
    if (!cleaned) return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function normalizeCurrency(raw: unknown): {
  normalized: string | null;
  changed: boolean;
} {
  if (typeof raw !== 'string') return { normalized: null, changed: false };
  const trimmed = raw.trim();
  if (!trimmed) return { normalized: null, changed: false };
  const direct = CURRENCY_SYMBOL_MAP[trimmed] ?? CURRENCY_SYMBOL_MAP[trimmed.toUpperCase()];
  if (direct) {
    return { normalized: direct, changed: direct !== raw };
  }
  const stripped = trimmed.replace(/[^a-zA-Z]/g, '').toUpperCase();
  if (CURRENCY_SYMBOL_MAP[stripped]) {
    return { normalized: CURRENCY_SYMBOL_MAP[stripped]!, changed: CURRENCY_SYMBOL_MAP[stripped] !== raw };
  }
  return { normalized: null, changed: false };
}

export function normalizeIsoDate(raw: unknown): {
  normalized: string | null;
  changed: boolean;
} {
  if (typeof raw !== 'string') return { normalized: null, changed: false };
  const trimmed = raw.trim();
  if (!trimmed) return { normalized: null, changed: false };

  // Already canonical YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return { normalized: trimmed, changed: trimmed !== raw };
  }

  // YYYY/MM/DD
  const slashIso = trimmed.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  if (slashIso) {
    const [, y, m, d] = slashIso;
    const monthNum = Number(m);
    const dayNum = Number(d);
    if (monthNum >= 1 && monthNum <= 12 && dayNum >= 1 && dayNum <= 31) {
      const iso = `${y}-${m!.padStart(2, '0')}-${d!.padStart(2, '0')}`;
      return { normalized: iso, changed: true };
    }
  }

  // DD/MM/YYYY or MM/DD/YYYY (supports European/Indian DD/MM/YYYY when first token > 12)
  const numericDate = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (numericDate) {
    const [, first, second, y] = numericDate;
    const a = Number(first);
    const b = Number(second);
    if (a > 12 && a <= 31 && b >= 1 && b <= 12) {
      // Unambiguously DD/MM/YYYY (e.g., 14/12/2026)
      const iso = `${y}-${second!.padStart(2, '0')}-${first!.padStart(2, '0')}`;
      return { normalized: iso, changed: true };
    }
    if (a >= 1 && a <= 12 && b >= 1 && b <= 31) {
      // Standard MM/DD/YYYY
      const iso = `${y}-${first!.padStart(2, '0')}-${second!.padStart(2, '0')}`;
      return { normalized: iso, changed: true };
    }
  }

  // DD-MMM-YYYY or DD MMM YYYY (e.g., 14-Dec-2026)
  const dmyText = trimmed.match(/^(\d{1,2})[-\s]([A-Za-z]{3,9})[-\s](\d{4})$/);
  if (dmyText) {
    const parsedDmy = Date.parse(`${dmyText[2]} ${dmyText[1]}, ${dmyText[3]} UTC`);
    if (!Number.isNaN(parsedDmy)) {
      const iso = new Date(parsedDmy).toISOString().slice(0, 10);
      return { normalized: iso, changed: iso !== raw };
    }
  }

  // Natural language dates like "Dec 14, 2026"
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    const dt = new Date(parsed);
    const iso = dt.toISOString().slice(0, 10);
    return { normalized: iso, changed: iso !== raw };
  }

  return { normalized: null, changed: false };
}

export function inspectSecurityThreats(payload: Record<string, unknown>): DiagnosticIssue | null {
  const { cleaned: serialized } = stripZeroWidthChars(JSON.stringify(payload));
  for (const rule of SECURITY_THREAT_RULES) {
    const match = serialized.match(rule.pattern);
    if (match) {
      return {
        code: rule.code,
        classification: 'PERMANENT',
        field: 'payload',
        actual: match[0],
        reason: `${rule.reason} Matched signature "${match[0]}". Retries bypassed by security policy.`,
        repairable: false,
      };
    }
  }

  // Inspect adversarial metadata flags attached by PDF / Document adapters
  const fileMeta = payload['_file_meta'];
  if (fileMeta && typeof fileMeta === 'object' && !Array.isArray(fileMeta)) {
    const meta = fileMeta as Record<string, unknown>;
    const operatorRemediated = meta['remediated_by_operator'] === true;
    const flags = Array.isArray(meta['security_flags'])
      ? meta['security_flags'].filter((f): f is string => typeof f === 'string')
      : [];
    if (!operatorRemediated && flags.length > 0) {
      return {
        code: 'SECURITY_PDF_HIDDEN_INJECTION',
        classification: 'PERMANENT',
        field: '_file_meta.security_flags',
        actual: flags.join(', '),
        reason: `Adversarial document sanitization scanner flagged hidden/obfuscated content (${flags.join('; ')}). Retries bypassed by security policy.`,
        repairable: false,
      };
    }
  }

  return null;
}

export interface ValidationAndHealingResult {
  valid: boolean;
  classification: ErrorClassification | 'OK';
  healed: boolean;
  issues: DiagnosticIssue[];
  repairsApplied: string[];
  normalizedPayload: Record<string, unknown>;
}

/**
 * Deterministic validation & self-healing evaluation:
 * - Classifies PERMANENT failures (security injection, missing mandatory business invariants,
 *   unparseable schemas, negative quantities) so workers NEVER retry them.
 * - Classifies RECOVERABLE / TRANSIENT anomalies (currency/date drift, formatted numeric strings,
 *   row/column/grand-total arithmetic skew) and computes deterministic repairs.
 */
export function evaluateAndHealPayload(
  payload: Record<string, unknown>,
  options: { applyRepairs: boolean }
): ValidationAndHealingResult {
  const securityThreat = inspectSecurityThreats(payload);
  if (securityThreat) {
    return {
      valid: false,
      classification: 'PERMANENT',
      healed: false,
      issues: [securityThreat],
      repairsApplied: [],
      normalizedPayload: payload,
    };
  }

  const issues: DiagnosticIssue[] = [];
  const repairsApplied: string[] = [];
  const working: Record<string, unknown> = structuredClone(payload);

  // Permanent invariant check: vendor_name and document_id must be present non-empty strings
  const vendorName = typeof working['vendor_name'] === 'string' ? working['vendor_name'].trim() : '';
  const documentId = typeof working['document_id'] === 'string' ? working['document_id'].trim() : '';

  if (!vendorName) {
    issues.push({
      code: 'MISSING_VENDOR_INVARIANT',
      classification: 'PERMANENT',
      field: 'vendor_name',
      expected: 'Non-empty string',
      actual: String(working['vendor_name'] ?? ''),
      reason: 'Mandatory business invariant vendor_name is missing or empty. Permanent failure — cannot be healed.',
      repairable: false,
    });
  }

  if (!documentId) {
    issues.push({
      code: 'MISSING_DOCUMENT_ID_INVARIANT',
      classification: 'PERMANENT',
      field: 'document_id',
      expected: 'Non-empty string',
      actual: String(working['document_id'] ?? ''),
      reason: 'Mandatory business invariant document_id is missing or empty. Permanent failure — cannot be healed.',
      repairable: false,
    });
  }

  // Source grounding check if raw_text is provided
  const rawFileMeta = working['_file_meta'];
  const synthesizedFields = new Set<string>(
    rawFileMeta &&
      typeof rawFileMeta === 'object' &&
      !Array.isArray(rawFileMeta) &&
      Array.isArray((rawFileMeta as Record<string, unknown>)['synthesized_fields'])
      ? ((rawFileMeta as Record<string, unknown>)['synthesized_fields'] as unknown[]).filter(
          (f): f is string => typeof f === 'string'
        )
      : []
  );

  if (typeof working['raw_text'] === 'string' && working['raw_text'].trim().length > 0) {
    const rawLower = working['raw_text'].toLowerCase();
    if (
      vendorName &&
      !synthesizedFields.has('vendor_name') &&
      !rawLower.includes(vendorName.toLowerCase())
    ) {
      issues.push({
        code: 'VENDOR_HALLUCINATION',
        classification: 'PERMANENT',
        field: 'vendor_name',
        expected: 'Verbatim substring in raw_text',
        actual: vendorName,
        reason: `vendor_name "${vendorName}" is not grounded in raw_text. Permanent grounding violation.`,
        repairable: false,
      });
    }
    if (
      documentId &&
      !synthesizedFields.has('document_id') &&
      !rawLower.includes(documentId.toLowerCase())
    ) {
      issues.push({
        code: 'DOC_ID_HALLUCINATION',
        classification: 'PERMANENT',
        field: 'document_id',
        expected: 'Verbatim substring in raw_text',
        actual: documentId,
        reason: `document_id "${documentId}" is not grounded in raw_text. Permanent grounding violation.`,
        repairable: false,
      });
    }
  }

  // Currency format drift check (recoverable)
  if ('currency' in working) {
    const { normalized, changed } = normalizeCurrency(working['currency']);
    if (!normalized) {
      issues.push({
        code: 'INVALID_CURRENCY_CODE',
        classification: 'PERMANENT',
        field: 'currency',
        expected: 'ISO 4217 code (INR, USD, EUR, GBP, etc.)',
        actual: String(working['currency']),
        reason: `Unrecognized currency "${String(working['currency'])}". Permanent schema violation.`,
        repairable: false,
      });
    } else if (changed) {
      if (options.applyRepairs) {
        repairsApplied.push(`Normalized currency "${String(working['currency'])}" -> "${normalized}"`);
        working['currency'] = normalized;
      } else {
        issues.push({
          code: 'CURRENCY_FORMAT_DRIFT',
          classification: 'TRANSIENT',
          field: 'currency',
          expected: normalized,
          actual: String(working['currency']),
          reason: `Currency "${String(working['currency'])}" drifted from ISO 4217 format; deterministic normalizer can repair to "${normalized}".`,
          repairable: true,
        });
      }
    }
  }

  // Date format drift check (recoverable)
  if ('date' in working) {
    const { normalized, changed } = normalizeIsoDate(working['date']);
    if (!normalized) {
      issues.push({
        code: 'UNPARSEABLE_DATE',
        classification: 'PERMANENT',
        field: 'date',
        expected: 'YYYY-MM-DD',
        actual: String(working['date']),
        reason: `Date "${String(working['date'])}" cannot be parsed into ISO-8601 format. Permanent schema violation.`,
        repairable: false,
      });
    } else if (changed) {
      if (options.applyRepairs) {
        repairsApplied.push(`Normalized date "${String(working['date'])}" -> "${normalized}"`);
        working['date'] = normalized;
      } else {
        issues.push({
          code: 'DATE_FORMAT_DRIFT',
          classification: 'TRANSIENT',
          field: 'date',
          expected: normalized,
          actual: String(working['date']),
          reason: `Date "${String(working['date'])}" drifted from ISO YYYY-MM-DD; deterministic parser can repair to "${normalized}".`,
          repairable: true,
        });
      }
    }
  }

  // Line items validation & deterministic arithmetic repair
  if (Array.isArray(working['line_items'])) {
    const rawItems = working['line_items'] as Array<Record<string, unknown>>;
    const normalizedItems: NormalizedLineItem[] = [];

    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i]!;
      const qty = parseNumericValue(item['qty']);
      const unitPrice = parseNumericValue(item['unit_price']);
      const amount = parseNumericValue(item['amount']);

      if (qty === null || unitPrice === null || amount === null) {
        issues.push({
          code: 'NON_NUMERIC_LINE_ITEM',
          classification: 'PERMANENT',
          field: `line_items[${i}]`,
          reason: `Line item ${i} contains unparseable numeric fields. Permanent schema violation.`,
          repairable: false,
        });
        continue;
      }

      if (qty <= 0 || unitPrice < 0) {
        issues.push({
          code: 'INVALID_LINE_ITEM_BOUNDS',
          classification: 'PERMANENT',
          field: `line_items[${i}]`,
          actual: `qty=${qty}, unit_price=${unitPrice}`,
          reason: `Line item ${i} violates positive quantity / non-negative unit_price invariant. Permanent failure.`,
          repairable: false,
        });
        continue;
      }

      const expectedAmount = roundCurrency(qty * unitPrice);
      const hadStringNumber =
        typeof item['qty'] === 'string' ||
        typeof item['unit_price'] === 'string' ||
        typeof item['amount'] === 'string';

      if (hadStringNumber && !options.applyRepairs) {
        issues.push({
          code: 'NUMERIC_STRING_DRIFT',
          classification: 'TRANSIENT',
          field: `line_items[${i}]`,
          reason: `Line item ${i} has string-formatted numeric fields repairable via deterministic coercion.`,
          repairable: true,
        });
      }

      if (Math.abs(expectedAmount - amount) > MATH_EPSILON) {
        if (options.applyRepairs) {
          repairsApplied.push(
            `Repaired line_items[${i}].amount from ${amount.toFixed(2)} to ${expectedAmount.toFixed(2)} (${qty} × ${unitPrice.toFixed(2)})`
          );
          normalizedItems.push({
            id: String(item['id'] ?? `LI-${i + 1}`),
            description: String(item['description'] ?? 'Item'),
            qty,
            unit_price: unitPrice,
            amount: expectedAmount,
          });
        } else {
          issues.push({
            code: 'ROW_MATH_MISMATCH',
            classification: 'TRANSIENT',
            field: `line_items[${i}].amount`,
            expected: expectedAmount,
            actual: amount,
            reason: `Row math drift on line_items[${i}]: expected ${expectedAmount.toFixed(2)}, actual ${amount.toFixed(2)}.`,
            repairable: true,
          });
          normalizedItems.push({
            id: String(item['id'] ?? `LI-${i + 1}`),
            description: String(item['description'] ?? 'Item'),
            qty,
            unit_price: unitPrice,
            amount,
          });
        }
      } else {
        if (hadStringNumber && options.applyRepairs) {
          repairsApplied.push(`Coerced string numeric fields on line_items[${i}]`);
        }
        normalizedItems.push({
          id: String(item['id'] ?? `LI-${i + 1}`),
          description: String(item['description'] ?? 'Item'),
          qty,
          unit_price: unitPrice,
          amount: roundCurrency(amount),
        });
      }
    }

    if (options.applyRepairs) {
      working['line_items'] = normalizedItems;
    }

    // Column Sum check
    const computedSubtotal = roundCurrency(
      normalizedItems.reduce((sum, item) => sum + item.amount, 0)
    );
    const parsedSubtotal = parseNumericValue(working['subtotal']);
    if (parsedSubtotal === null) {
      issues.push({
        code: 'INVALID_SUBTOTAL',
        classification: 'PERMANENT',
        field: 'subtotal',
        reason: 'subtotal is missing or non-numeric. Permanent schema violation.',
        repairable: false,
      });
    } else if (Math.abs(computedSubtotal - parsedSubtotal) > MATH_EPSILON) {
      if (options.applyRepairs) {
        repairsApplied.push(
          `Repaired subtotal from ${parsedSubtotal.toFixed(2)} to ${computedSubtotal.toFixed(2)}`
        );
        working['subtotal'] = computedSubtotal;
      } else {
        issues.push({
          code: 'COLUMN_SUM_MISMATCH',
          classification: 'TRANSIENT',
          field: 'subtotal',
          expected: computedSubtotal,
          actual: parsedSubtotal,
          reason: `Subtotal ${parsedSubtotal.toFixed(2)} does not match sum of line items ${computedSubtotal.toFixed(2)}.`,
          repairable: true,
        });
      }
    } else if (options.applyRepairs && typeof working['subtotal'] === 'string') {
      repairsApplied.push(`Coerced subtotal string to number ${parsedSubtotal}`);
      working['subtotal'] = parsedSubtotal;
    }

    // Grand Total check
    const activeSubtotal =
      options.applyRepairs && typeof working['subtotal'] === 'number'
        ? working['subtotal']
        : parsedSubtotal ?? computedSubtotal;
    const parsedTax = parseNumericValue(working['tax_amount'] ?? 0) ?? 0;
    const parsedGrandTotal = parseNumericValue(working['grand_total']);
    const expectedGrandTotal = roundCurrency(activeSubtotal + parsedTax);

    if (parsedGrandTotal === null) {
      issues.push({
        code: 'INVALID_GRAND_TOTAL',
        classification: 'PERMANENT',
        field: 'grand_total',
        reason: 'grand_total is missing or non-numeric. Permanent schema violation.',
        repairable: false,
      });
    } else if (Math.abs(expectedGrandTotal - parsedGrandTotal) > MATH_EPSILON) {
      if (options.applyRepairs) {
        repairsApplied.push(
          `Repaired grand_total from ${parsedGrandTotal.toFixed(2)} to ${expectedGrandTotal.toFixed(2)} (${activeSubtotal.toFixed(2)} + ${parsedTax.toFixed(2)})`
        );
        working['tax_amount'] = parsedTax;
        working['grand_total'] = expectedGrandTotal;
      } else {
        issues.push({
          code: 'GRAND_TOTAL_MISMATCH',
          classification: 'TRANSIENT',
          field: 'grand_total',
          expected: expectedGrandTotal,
          actual: parsedGrandTotal,
          reason: `Grand total ${parsedGrandTotal.toFixed(2)} does not equal subtotal + tax (${expectedGrandTotal.toFixed(2)}).`,
          repairable: true,
        });
      }
    } else if (options.applyRepairs) {
      working['tax_amount'] = parsedTax;
      working['grand_total'] = parsedGrandTotal;
    }
  }

  const hasPermanent = issues.some((i) => i.classification === 'PERMANENT');
  const hasTransient = issues.some((i) => i.classification === 'TRANSIENT');

  if (hasPermanent) {
    return {
      valid: false,
      classification: 'PERMANENT',
      healed: false,
      issues,
      repairsApplied,
      normalizedPayload: working,
    };
  }

  if (hasTransient) {
    return {
      valid: false,
      classification: 'TRANSIENT',
      healed: false,
      issues,
      repairsApplied,
      normalizedPayload: working,
    };
  }

  return {
    valid: true,
    classification: 'OK',
    healed: repairsApplied.length > 0,
    issues: [],
    repairsApplied,
    normalizedPayload: working,
  };
}
