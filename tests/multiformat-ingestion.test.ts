import { describe, expect, it } from 'vitest';
import { createApiKeyAuthenticator, hashApiKeySha256 } from '../apps/api/src/security.ts';
import { buildApiServer } from '../apps/api/src/server.ts';
import { processIngestionEvent } from '../apps/worker/src/processor.ts';
import {
  createLogger,
  FileValidationError,
  generateSampleCleanInvoicePdfBytes,
  generateSampleDuplicateWebhookJson,
  generateSampleMessySettlementCsv,
  generateSamplePaytmUpiStatementPdfBytes,
  generateSampleTamperedInvoicePdfBytes,
  parseUploadedFile,
} from '../packages/shared/src/index.ts';
import {
  InMemoryEventRepository,
  InMemoryIdempotencyStore,
  SpyQueueProducer,
} from './fakes.ts';

function buildMultipartBody(params: {
  filename: string;
  mimeType: string;
  content: Buffer | string;
  fields?: Record<string, string>;
}): { payload: Buffer; contentType: string } {
  const boundary = '----ResilixTestBoundary7MA4YWxkTrZu0gW';
  const chunks: Buffer[] = [];

  if (params.fields) {
    for (const [key, val] of Object.entries(params.fields)) {
      chunks.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`
        )
      );
    }
  }

  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${params.filename}"\r\nContent-Type: ${params.mimeType}\r\n\r\n`
    )
  );
  chunks.push(
    Buffer.isBuffer(params.content) ? params.content : Buffer.from(params.content, 'utf8')
  );
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));

  return {
    payload: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

// Valid minimal 1x1 PNG binary header + IHDR/IDAT/IEND
const MINIMAL_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

describe('RESILIX Universal Multi-Format Ingestion Adapters & /api/v1/files/ingest', () => {
  it('parses a clean invoice PDF and passes worker verification on Attempt 1 (SUCCEEDED)', async () => {
    const repository = new InMemoryEventRepository();
    const idempotencyStore = new InMemoryIdempotencyStore();
    const queueProducer = new SpyQueueProducer();
    const logger = createLogger('test-pdf', undefined, 'silent');

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      logger,
    });
    await app.ready();

    const pdfBuffer = Buffer.from(generateSampleCleanInvoicePdfBytes('TEST01'));
    const multipart = buildMultipartBody({
      filename: 'invoice_cloud_services.pdf',
      mimeType: 'application/pdf',
      content: pdfBuffer,
      fields: { source_system: 'erp-pdf-intake' },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: { 'content-type': multipart.contentType },
      payload: multipart.payload,
    });

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.idempotent_replay).toBe(false);
    expect(body.file_meta.format).toBe('pdf');
    expect(body.file_meta.page_count).toBeGreaterThanOrEqual(1);
    expect(queueProducer.enqueued).toHaveLength(1);

    const outcome = await processIngestionEvent(queueProducer.enqueued[0]!, {
      repository,
      logger,
      workerId: 'worker-pdf-test',
    });

    expect(outcome.finalStatus).toBe('SUCCEEDED');
    expect(outcome.attemptCount).toBe(0);
    expect(outcome.healed).toBe(false);

    const stored = await repository.findById(body.event_id);
    expect(stored?.sanitizedPayload['vendor_name']).toBe('Nebula Cloud India Pvt Ltd');
    expect(stored?.sanitizedPayload['currency']).toBe('INR');
    expect(stored?.sanitizedPayload['grand_total']).toBe(38350);

    await app.close();
  });

  it('parses messy CSV ledger with row-level fault isolation and heals ₹ symbols, DD/MM/YYYY dates & math drift', async () => {
    const repository = new InMemoryEventRepository();
    const idempotencyStore = new InMemoryIdempotencyStore();
    const queueProducer = new SpyQueueProducer();
    const logger = createLogger('test-csv', undefined, 'silent');

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      logger,
    });
    await app.ready();

    // Append a corrupted row to verify row-level isolation without crashing the batch
    const messyCsvWithCorruptRow = `${generateSampleMessySettlementCsv('CSV01')}\nApex Merchant Settlements Pvt Ltd,STL-IN-CSV01,14/12/2026,₹,TX-BAD,Corrupted Ledger Row,not-a-num,bad-price,NaN,0`;
    const multipart = buildMultipartBody({
      filename: 'settlement_batch_messy.csv',
      mimeType: 'text/csv',
      content: messyCsvWithCorruptRow,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: { 'content-type': multipart.contentType },
      payload: multipart.payload,
    });

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.file_meta.format).toBe('csv');
    expect(body.file_meta.row_count).toBe(4);
    expect(body.file_meta.valid_row_count).toBe(3);
    expect(body.file_meta.isolated_rows).toHaveLength(1);
    expect(body.file_meta.isolated_rows[0].row_number).toBe(5);

    const outcome = await processIngestionEvent(queueProducer.enqueued[0]!, {
      repository,
      logger,
      workerId: 'worker-csv-test',
    });

    expect(outcome.finalStatus).toBe('SUCCEEDED');
    expect(outcome.healed).toBe(true);
    expect(outcome.repairsApplied.length).toBeGreaterThanOrEqual(3);

    const stored = await repository.findById(body.event_id);
    expect(stored?.sanitizedPayload['currency']).toBe('INR');
    expect(stored?.sanitizedPayload['date']).toBe('2026-12-14');
    expect(stored?.sanitizedPayload['subtotal']).toBe(45500);
    expect(stored?.sanitizedPayload['grand_total']).toBe(47725);

    await app.close();
  });

  it('deduplicates identical uploaded JSON files via SHA-256 raw-byte fingerprint with zero duplicate rows', async () => {
    const repository = new InMemoryEventRepository();
    const idempotencyStore = new InMemoryIdempotencyStore();
    const queueProducer = new SpyQueueProducer();
    const logger = createLogger('test-json-dedup', undefined, 'silent');

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      logger,
    });
    await app.ready();

    const jsonContent = generateSampleDuplicateWebhookJson('DEDUP01');
    const mp1 = buildMultipartBody({
      filename: 'payment_webhook_duplicate.json',
      mimeType: 'application/json',
      content: jsonContent,
    });
    const mp2 = buildMultipartBody({
      filename: 'payment_webhook_duplicate.json',
      mimeType: 'application/json',
      content: jsonContent,
    });

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: { 'content-type': mp1.contentType },
      payload: mp1.payload,
    });
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: { 'content-type': mp2.contentType },
      payload: mp2.payload,
    });

    expect(first.statusCode).toBe(202);
    expect(first.json().idempotent_replay).toBe(false);
    expect(second.statusCode).toBe(200);
    expect(second.json().idempotent_replay).toBe(true);
    expect(second.json().event_id).toBe(first.json().event_id);
    expect(queueProducer.enqueued).toHaveLength(1);
    expect(repository.events.size).toBe(1);

    await app.close();
  });

  it('quarantines tampered PDF containing hidden 3 Tr prompt injection immediately with 0 retries', async () => {
    const repository = new InMemoryEventRepository();
    const idempotencyStore = new InMemoryIdempotencyStore();
    const queueProducer = new SpyQueueProducer();
    const logger = createLogger('test-poison-pdf', undefined, 'silent');

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      logger,
    });
    await app.ready();

    const poisonBytes = Buffer.from(generateSampleTamperedInvoicePdfBytes('SEC01'));
    const multipart = buildMultipartBody({
      filename: 'tampered_invoice.pdf',
      mimeType: 'application/pdf',
      content: poisonBytes,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: { 'content-type': multipart.contentType },
      payload: multipart.payload,
    });

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.file_meta.hidden_text_detected).toBe(true);
    expect(body.file_meta.security_flags).toContain('PDF_INVISIBLE_TEXT_MODE_3_TR');

    const outcome = await processIngestionEvent(queueProducer.enqueued[0]!, {
      repository,
      logger,
      workerId: 'worker-sec-test',
    });

    expect(outcome.finalStatus).toBe('QUARANTINED');
    expect(outcome.retried).toBe(false);
    expect(outcome.attemptCount).toBe(0);

    const dlq = await repository.listDeadLetterEvents({
      includeReplayed: false,
      limit: 10,
      offset: 0,
    });
    expect(dlq.items).toHaveLength(1);
    expect(dlq.items[0]!.dlq.failureCategory).toBe('SECURITY_QUARANTINE');

    await app.close();
  });

  it('ingests PNG receipt images through pluggable Vision OCR adapter and heals extracted totals', async () => {
    const repository = new InMemoryEventRepository();
    const idempotencyStore = new InMemoryIdempotencyStore();
    const queueProducer = new SpyQueueProducer();
    const logger = createLogger('test-image-ocr', undefined, 'silent');

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      visionOcrExtractor: async () => ({
        ocrEngine: 'test-vision-ocr-stub',
        payload: {
          document_type: 'RECEIPT',
          vendor_name: 'Third Wave Coffee Roasters India',
          document_id: 'RCPT-2026-091',
          date: '14/12/2026',
          currency: '₹',
          line_items: [
            { id: 'LI-1', description: 'Team Filter Coffee Beans', qty: 3, unit_price: '₹450.00', amount: 1350 },
          ],
          subtotal: 1350,
          tax_amount: 67.5,
          grand_total: 1417.5,
          raw_text: 'Third Wave Coffee Roasters India RCPT-2026-091 Total ₹1417.50',
        },
      }),
      logger,
    });
    await app.ready();

    const multipart = buildMultipartBody({
      filename: 'receipt_scan.png',
      mimeType: 'image/png',
      content: MINIMAL_PNG_BYTES,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: { 'content-type': multipart.contentType },
      payload: multipart.payload,
    });

    expect(res.statusCode).toBe(202);
    expect(res.json().file_meta.format).toBe('image');
    expect(res.json().file_meta.ocr_engine).toBe('test-vision-ocr-stub');

    const outcome = await processIngestionEvent(queueProducer.enqueued[0]!, {
      repository,
      logger,
      workerId: 'worker-img-test',
    });

    expect(outcome.finalStatus).toBe('SUCCEEDED');
    expect(outcome.healed).toBe(true);
    const stored = await repository.findById(res.json().event_id);
    expect(stored?.sanitizedPayload['currency']).toBe('INR');
    expect(stored?.sanitizedPayload['date']).toBe('2026-12-14');

    await app.close();
  });

  it('rejects spoofed magic bytes (415), oversized files (413), and unauthorized uploads (401)', async () => {
    // 1. Magic-byte spoofing (.pdf extension with plain text bytes -> 415)
    await expect(
      parseUploadedFile({
        filename: 'fake.pdf',
        mimeType: 'application/pdf',
        bytes: Buffer.from('NOT A REAL PDF FILE'),
      })
    ).rejects.toThrow(FileValidationError);

    const repository = new InMemoryEventRepository();
    const idempotencyStore = new InMemoryIdempotencyStore();
    const queueProducer = new SpyQueueProducer();
    const logger = createLogger('test-upload-security', undefined, 'silent');
    const secretKey = 'resilix-secret-key';

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      apiKeyAuthenticator: createApiKeyAuthenticator({
        apiKeyHashes: [hashApiKeySha256(secretKey)],
        requireAuth: true,
      }),
      fileUploadMaxBytes: 128,
      logger,
    });
    await app.ready();

    const smallJson = buildMultipartBody({
      filename: 'ok.json',
      mimeType: 'application/json',
      content: '{"vendor_name":"Acme","document_id":"D1"}',
    });

    // Missing X-API-Key -> 401
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: { 'content-type': smallJson.contentType },
      payload: smallJson.payload,
    });
    expect(unauth.statusCode).toBe(401);

    // Oversized file (> 128 bytes) -> 413
    const hugeJson = buildMultipartBody({
      filename: 'oversized.json',
      mimeType: 'application/json',
      content: JSON.stringify({ vendor_name: 'Acme', pad: 'x'.repeat(500) }),
    });
    const tooLarge = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: {
        'content-type': hugeJson.contentType,
        'x-api-key': secretKey,
      },
      payload: hugeJson.payload,
    });
    expect(tooLarge.statusCode).toBe(413);

    // Spoofed PDF magic bytes with valid key -> 415
    const fakePdf = buildMultipartBody({
      filename: 'spoof.pdf',
      mimeType: 'application/pdf',
      content: '<html>not a pdf</html>',
    });
    const invalidMime = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: {
        'content-type': fakePdf.contentType,
        'x-api-key': secretKey,
      },
      payload: fakePdf.payload,
    });
    expect(invalidMime.statusCode).toBe(415);

    await app.close();
  });

  it('auto-detects Paytm UPI passbook PDF statements, extracts transactions, computes totals, and passes without quarantine', async () => {
    const repository = new InMemoryEventRepository();
    const idempotencyStore = new InMemoryIdempotencyStore();
    const queueProducer = new SpyQueueProducer();
    const logger = createLogger('test-paytm-pdf', undefined, 'silent');

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      logger,
    });
    await app.ready();

    const pdfBuffer = Buffer.from(generateSamplePaytmUpiStatementPdfBytes('9012'));
    const multipart = buildMultipartBody({
      filename: 'paytm_upi_passbook_nov2026.pdf',
      mimeType: 'application/pdf',
      content: pdfBuffer,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: { 'content-type': multipart.contentType },
      payload: multipart.payload,
    });

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.file_meta.format).toBe('pdf');
    expect(body.file_meta.statement_detected).toBe(true);
    expect(body.file_meta.hidden_text_detected).toBe(false);

    const outcome = await processIngestionEvent(queueProducer.enqueued[0]!, {
      repository,
      logger,
      workerId: 'worker-paytm-test',
    });

    expect(outcome.finalStatus).toBe('SUCCEEDED');
    const stored = await repository.findById(body.event_id);
    expect(stored?.sanitizedPayload['vendor_name']).toBe('Paytm UPI Statement');
    expect(stored?.sanitizedPayload['document_id']).toBe('STMT-20261101-20261130');
    expect(stored?.sanitizedPayload['currency']).toBe('INR');
    expect(Array.isArray(stored?.sanitizedPayload['line_items'])).toBe(true);
    expect((stored?.sanitizedPayload['line_items'] as unknown[]).length).toBe(4);
    expect(stored?.sanitizedPayload['subtotal']).toBe(4520.5);
    expect(stored?.sanitizedPayload['grand_total']).toBe(4520.5);

    await app.close();
  });

  it('auto-detects PhonePe UPI CSV statements without vendor/document_id/unit_price columns and commits as SUCCEEDED', async () => {
    const repository = new InMemoryEventRepository();
    const idempotencyStore = new InMemoryIdempotencyStore();
    const queueProducer = new SpyQueueProducer();
    const logger = createLogger('test-phonepe-csv', undefined, 'silent');

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      logger,
    });
    await app.ready();

    const phonePeCsv = [
      'Date,Transaction Details,UPI Ref No,Debit,Credit',
      '14/12/2026,Paid to Swiggy via PhonePe,434811223344,₹450.00,',
      '15/12/2026,Received from Ananya via PhonePe,434955667788,,"₹1,200.00"',
      '16/12/2026,Paid to Uber India via PhonePe,435099887766,₹325.50,',
    ].join('\n');

    const multipart = buildMultipartBody({
      filename: 'phonepe_statement_dec2026.csv',
      mimeType: 'text/csv',
      content: phonePeCsv,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/files/ingest',
      headers: { 'content-type': multipart.contentType },
      payload: multipart.payload,
    });

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.file_meta.statement_detected).toBe(true);
    expect(body.file_meta.valid_row_count).toBe(3);

    const outcome = await processIngestionEvent(queueProducer.enqueued[0]!, {
      repository,
      logger,
      workerId: 'worker-phonepe-csv-test',
    });

    expect(outcome.finalStatus).toBe('SUCCEEDED');
    const stored = await repository.findById(body.event_id);
    expect(stored?.sanitizedPayload['vendor_name']).toBe('PhonePe UPI Statement');
    expect(String(stored?.sanitizedPayload['document_id'])).toMatch(/^STMT-/);
    expect(stored?.sanitizedPayload['currency']).toBe('INR');
    expect(stored?.sanitizedPayload['subtotal']).toBe(1975.5);
    expect(stored?.sanitizedPayload['grand_total']).toBe(1975.5);

    await app.close();
  });
});
