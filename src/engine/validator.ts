import type {
  CheckSummary,
  ExtractedDocument,
  ValidationError,
  ValidationResult,
} from '../types/ingestion';

const MATH_TOLERANCE = 0.01;

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Pure deterministic symbolic validator.
 * Zero AI calls, zero side effects — strictly arithmetic invariants and verbatim source grounding.
 */
export const ValidatorEngine = {
  validate(doc: ExtractedDocument, rawDocumentText: string): ValidationResult {
    const errors: ValidationError[] = [];

    // Check 1 (Row Math): For every line item, verify Math.abs((qty * unit_price) - amount) <= 0.01
    doc.line_items.forEach((item, index) => {
      const expectedAmount = roundCurrency(item.qty * item.unit_price);
      const diff = Math.abs(item.qty * item.unit_price - item.amount);
      if (Number.isNaN(diff) || diff > MATH_TOLERANCE) {
        errors.push({
          code: 'ROW_MATH_MISMATCH',
          field: `line_items[${index}].amount`,
          expected: expectedAmount,
          actual: item.amount,
          message: `Line item "${item.description || item.id}" math error: ${item.qty} × ${item.unit_price.toFixed(2)} = ${expectedAmount.toFixed(2)}, but extracted amount is ${item.amount.toFixed(2)} (Δ ${diff.toFixed(2)}).`,
        });
      }
    });

    // Check 2 (Column Sum): Verify Math.abs(sum(line_items.amount) - subtotal) <= 0.01
    const computedSubtotal = roundCurrency(
      doc.line_items.reduce((sum, item) => sum + (Number.isFinite(item.amount) ? item.amount : 0), 0)
    );
    const subtotalDiff = Math.abs(computedSubtotal - doc.subtotal);
    if (Number.isNaN(subtotalDiff) || subtotalDiff > MATH_TOLERANCE) {
      errors.push({
        code: 'COLUMN_SUM_MISMATCH',
        field: 'subtotal',
        expected: computedSubtotal,
        actual: doc.subtotal,
        message: `Column sum mismatch: sum of ${doc.line_items.length} line item amounts is ${computedSubtotal.toFixed(2)}, but extracted subtotal is ${doc.subtotal.toFixed(2)} (Δ ${subtotalDiff.toFixed(2)}).`,
      });
    }

    // Check 3 (Grand Total): Verify Math.abs((subtotal + tax_amount) - grand_total) <= 0.01
    const computedGrandTotal = roundCurrency(doc.subtotal + doc.tax_amount);
    const grandTotalDiff = Math.abs(computedGrandTotal - doc.grand_total);
    if (Number.isNaN(grandTotalDiff) || grandTotalDiff > MATH_TOLERANCE) {
      errors.push({
        code: 'GRAND_TOTAL_MISMATCH',
        field: 'grand_total',
        expected: computedGrandTotal,
        actual: doc.grand_total,
        message: `Grand total mismatch: subtotal (${doc.subtotal.toFixed(2)}) + tax (${doc.tax_amount.toFixed(2)}) = ${computedGrandTotal.toFixed(2)}, but extracted grand_total is ${doc.grand_total.toFixed(2)} (Δ ${grandTotalDiff.toFixed(2)}).`,
      });
    }

    // Check 4 (Source Grounding): Verify vendor_name and document_id appear case-insensitively in raw text
    const normalizedSource = rawDocumentText.toLowerCase();
    const vendorName = doc.vendor_name.trim();
    const documentId = doc.document_id.trim();

    if (!vendorName || !normalizedSource.includes(vendorName.toLowerCase())) {
      errors.push({
        code: 'VENDOR_HALLUCINATION',
        field: 'vendor_name',
        expected: 'Verbatim substring in raw source text',
        actual: vendorName || '(empty)',
        message: `Source grounding failed: vendor_name "${vendorName || '(empty)'}" does not appear in raw document text (possible hallucination).`,
      });
    }

    if (!documentId || !normalizedSource.includes(documentId.toLowerCase())) {
      errors.push({
        code: 'DOC_ID_HALLUCINATION',
        field: 'document_id',
        expected: 'Verbatim substring in raw source text',
        actual: documentId || '(empty)',
        message: `Source grounding failed: document_id "${documentId || '(empty)'}" does not appear in raw document text (possible hallucination).`,
      });
    }

    return {
      passed: errors.length === 0,
      errors,
    };
  },

  summarizeChecks(result: ValidationResult | null): CheckSummary[] {
    const errors = result?.errors ?? [];
    const rowErrors = errors.filter((e) => e.code === 'ROW_MATH_MISMATCH');
    const colErrors = errors.filter((e) => e.code === 'COLUMN_SUM_MISMATCH');
    const grandErrors = errors.filter((e) => e.code === 'GRAND_TOTAL_MISMATCH');
    const groundErrors = errors.filter(
      (e) => e.code === 'VENDOR_HALLUCINATION' || e.code === 'DOC_ID_HALLUCINATION'
    );

    return [
      {
        id: 'ROW_MATH',
        label: 'Row Math Invariant',
        rule: '|(qty × unit_price) - amount| ≤ 0.01',
        passed: result !== null && rowErrors.length === 0,
        errorCount: rowErrors.length,
      },
      {
        id: 'COLUMN_SUM',
        label: 'Column Sum Invariant',
        rule: '|∑(line_items.amount) - subtotal| ≤ 0.01',
        passed: result !== null && colErrors.length === 0,
        errorCount: colErrors.length,
      },
      {
        id: 'GRAND_TOTAL',
        label: 'Grand Total Invariant',
        rule: '|(subtotal + tax_amount) - grand_total| ≤ 0.01',
        passed: result !== null && grandErrors.length === 0,
        errorCount: grandErrors.length,
      },
      {
        id: 'SOURCE_GROUNDING',
        label: 'Source Grounding Check',
        rule: 'vendor_name & document_id ⊂ raw_text',
        passed: result !== null && groundErrors.length === 0,
        errorCount: groundErrors.length,
      },
    ];
  },
};
