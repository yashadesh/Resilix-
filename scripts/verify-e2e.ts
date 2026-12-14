import crypto from 'node:crypto';
import {
  generateSampleCleanInvoicePdfBytes,
  generateSampleDuplicateWebhookJson,
  generateSampleMessySettlementCsv,
  generateSampleTamperedInvoicePdfBytes,
} from '../packages/shared/src/sampleFiles.ts';

const BASE_URL = (process.env['E2E_BASE_URL'] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const API_KEY = process.env['E2E_API_KEY'] ?? '';

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (API_KEY) {
    headers['X-API-Key'] = API_KEY;
  }
  return headers;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function pollEventUntil(
  eventId: string,
  predicate: (detail: any) => boolean,
  timeoutMs = 10_000
): Promise<any> {
  const started = Date.now();
  let last: any = null;
  while (Date.now() - started < timeoutMs) {
    const res = await fetch(`${BASE_URL}/api/v1/events/${eventId}`, {
      headers: authHeaders(),
    });
    if (res.ok) {
      last = await res.json();
      if (predicate(last)) {
        return last;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `Timed out waiting for event ${eventId}. Last status: ${last?.event?.status ?? 'unknown'}`
  );
}

async function uploadMultipartFile(params: {
  filename: string;
  mimeType: string;
  bytes: Uint8Array | string;
  sourceSystem: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: any; traceparent: string | null }> {
  const form = new FormData();
  const blobPart =
    typeof params.bytes === 'string'
      ? params.bytes
      : new Uint8Array(params.bytes).buffer;
  const blob = new Blob([blobPart], { type: params.mimeType });
  form.append('file', blob, params.filename);
  form.append('source_system', params.sourceSystem);

  const res = await fetch(`${BASE_URL}/api/v1/files/ingest`, {
    method: 'POST',
    headers: authHeaders(params.headers),
    body: form,
  });

  const body = await res.json();
  return {
    status: res.status,
    body,
    traceparent: res.headers.get('traceparent'),
  };
}

async function main() {
  const runId = crypto.randomBytes(3).toString('hex').toUpperCase();
  console.log(`\n=== RESILIX Automated E2E Verifier (run=${runId}, target=${BASE_URL}) ===\n`);

  // 1. Health Check (PostgreSQL + Redis)
  const healthRes = await fetch(`${BASE_URL}/health`);
  const healthBody = (await healthRes.json()) as any;
  assert(healthRes.status === 200 && healthBody.status === 'ok', 'GET /health did not return ok');
  assert(healthBody.dependencies?.postgres?.ok === true, 'PostgreSQL health is not ok');
  console.log(
    `[PASS 1/6] GET /health -> status=ok (postgres=${healthBody.dependencies.postgres.latencyMs}ms, redis=${healthBody.dependencies.redis.ok})`
  );

  // 2. Clean PDF Upload + W3C traceparent Propagation -> Attempt 1 SUCCEEDED
  const customTraceId = crypto.randomBytes(16).toString('hex');
  const customSpanId = crypto.randomBytes(8).toString('hex');
  const traceparentHeader = `00-${customTraceId}-${customSpanId}-01`;

  const cleanPdfRes = await uploadMultipartFile({
    filename: `invoice_cloud_services_${runId}.pdf`,
    mimeType: 'application/pdf',
    bytes: generateSampleCleanInvoicePdfBytes(runId),
    sourceSystem: 'e2e-pdf-verifier',
    headers: { traceparent: traceparentHeader },
  });
  assert(cleanPdfRes.status === 202, `Expected 202 for clean PDF, got ${cleanPdfRes.status}`);
  assert(cleanPdfRes.body.file_meta?.format === 'pdf', 'Expected pdf file_meta');
  assert(cleanPdfRes.body.trace_id === customTraceId, 'W3C trace_id did not propagate on PDF ingest');

  const cleanDetail = await pollEventUntil(
    cleanPdfRes.body.event_id,
    (d) => d.event?.status === 'SUCCEEDED'
  );
  assert(cleanDetail.event.attemptCount === 0, 'Clean PDF should succeed on Attempt 1 (0 retries)');
  assert(cleanDetail.event.traceId === customTraceId, 'Persisted traceId mismatch on clean PDF');
  assert(
    Array.isArray(cleanDetail.trace_spans) &&
      cleanDetail.trace_spans.some((s: any) => s.service === 'resilix-api') &&
      cleanDetail.trace_spans.some((s: any) => s.service === 'resilix-worker'),
    'Expected API and Worker trace spans under the propagated W3C trace_id'
  );
  console.log(
    `[PASS 2/6] Clean PDF -> event_id=${cleanPdfRes.body.event_id.slice(0, 8)}... SUCCEEDED (Attempt 1, trace_spans=${cleanDetail.trace_spans.length})`
  );

  // 3. Messy CSV Batch -> Visible HEALING -> SUCCEEDED (₹ -> INR, 14/12/2026 -> 2026-12-14, math repaired)
  const messyCsvRes = await uploadMultipartFile({
    filename: `settlement_batch_messy_${runId}.csv`,
    mimeType: 'text/csv',
    bytes: generateSampleMessySettlementCsv(runId),
    sourceSystem: 'e2e-csv-verifier',
  });
  assert(messyCsvRes.status === 202, `Expected 202 for messy CSV, got ${messyCsvRes.status}`);

  const csvDetail = await pollEventUntil(
    messyCsvRes.body.event_id,
    (d) => d.event?.status === 'SUCCEEDED'
  );
  const hadHealingStep = csvDetail.audit_logs.some((log: any) => log.toState === 'HEALING');
  assert(hadHealingStep, 'Messy CSV did not record a HEALING audit transition');
  assert(csvDetail.event.sanitizedPayload?.currency === 'INR', 'CSV currency did not heal to INR');
  assert(csvDetail.event.sanitizedPayload?.date === '2026-12-14', 'CSV date did not heal to 2026-12-14');
  assert(
    csvDetail.event.sanitizedPayload?.subtotal === 45500,
    `Expected healed CSV subtotal 45500, got ${csvDetail.event.sanitizedPayload?.subtotal}`
  );
  console.log(
    `[PASS 3/6] Messy CSV -> HEALING -> SUCCEEDED (currency=INR, date=2026-12-14, subtotal=45500)`
  );

  // 4. Duplicate JSON Webhook File -> Instant SHA-256 Deduplication (202 -> 200 idempotent_replay: true)
  const dupJson = generateSampleDuplicateWebhookJson(runId);
  const dupFirst = await uploadMultipartFile({
    filename: `payment_webhook_duplicate_${runId}.json`,
    mimeType: 'application/json',
    bytes: dupJson,
    sourceSystem: 'e2e-json-verifier',
  });
  assert(dupFirst.status === 202 && dupFirst.body.idempotent_replay === false, 'First JSON upload must return 202');

  const dupSecond = await uploadMultipartFile({
    filename: `payment_webhook_duplicate_${runId}.json`,
    mimeType: 'application/json',
    bytes: dupJson,
    sourceSystem: 'e2e-json-verifier',
  });
  assert(dupSecond.status === 200 && dupSecond.body.idempotent_replay === true, 'Duplicate JSON upload must return 200 idempotent_replay=true');
  assert(dupSecond.body.event_id === dupFirst.body.event_id, 'Duplicate upload returned a different event_id');
  console.log(
    `[PASS 4/6] Duplicate JSON -> 1st=202, 2nd=200 idempotent_replay=true (same event_id=${dupFirst.body.event_id.slice(0, 8)}...)`
  );

  // 5. Tampered Poison-Pill PDF -> QUARANTINED -> DLQ Patch -> Replay -> SUCCEEDED
  const poisonRes = await uploadMultipartFile({
    filename: `tampered_invoice_${runId}.pdf`,
    mimeType: 'application/pdf',
    bytes: generateSampleTamperedInvoicePdfBytes(runId),
    sourceSystem: 'e2e-security-verifier',
  });
  assert(poisonRes.status === 202, `Expected 202 for tampered PDF, got ${poisonRes.status}`);

  const poisonDetail = await pollEventUntil(
    poisonRes.body.event_id,
    (d) => d.event?.status === 'QUARANTINED'
  );
  assert(poisonDetail.event.attemptCount === 0, 'Quarantined PDF must bypass retries (0 attempts)');
  assert(
    Array.isArray(poisonDetail.dead_letter_records) && poisonDetail.dead_letter_records.length > 0,
    'Quarantined PDF must create a dead_letter_events record'
  );

  const dlqId = poisonDetail.dead_letter_records[0].id as string;
  const remediatedPayload = {
    ...poisonDetail.event.sanitizedPayload,
    grand_total: 55000,
    raw_text: `Sanitized verified invoice ${poisonDetail.event.sanitizedPayload.document_id} from ${poisonDetail.event.sanitizedPayload.vendor_name}`,
    _file_meta: {
      ...(poisonDetail.event.sanitizedPayload._file_meta ?? {}),
      security_flags: [],
      remediated_by_operator: true,
    },
  };

  const patchRes = await fetch(`${BASE_URL}/api/v1/dlq/${dlqId}/payload`, {
    method: 'PATCH',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      payload: remediatedPayload,
      resolved_by: 'e2e-verifier',
    }),
  });
  assert(patchRes.status === 200, `DLQ PATCH failed with HTTP ${patchRes.status}`);

  const replayRes = await fetch(`${BASE_URL}/api/v1/dlq/${dlqId}/replay`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ resolved_by: 'e2e-verifier', max_attempts: 3 }),
  });
  assert(replayRes.status === 202, `DLQ replay failed with HTTP ${replayRes.status}`);

  const replayedDetail = await pollEventUntil(
    poisonRes.body.event_id,
    (d) => d.event?.status === 'SUCCEEDED'
  );
  assert(replayedDetail.event.sanitizedPayload.grand_total === 55000, 'Replayed total mismatch');
  console.log(
    `[PASS 5/6] Tampered PDF -> QUARANTINED (0 retries) -> DLQ PATCH -> REPLAY -> SUCCEEDED`
  );

  // 6. Verify SQL Metrics Summary Reflects Real Counts
  const metricsRes = await fetch(`${BASE_URL}/api/v1/metrics/summary`, {
    headers: authHeaders(),
  });
  const metrics = (await metricsRes.json()) as any;
  assert(metricsRes.status === 200 && metrics.total_events >= 4, 'Metrics summary count too low');
  console.log(
    `[PASS 6/6] GET /api/v1/metrics/summary -> total_events=${metrics.total_events}, healed=${metrics.healed_succeeded_count}, p95=${metrics.p95_processing_latency_ms}ms`
  );

  console.log('\nALL 6/6 RESILIX E2E VERIFICATION CHECKS PASSED!\n');
}

main().catch((err) => {
  console.error('\nRESILIX E2E VERIFICATION FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
