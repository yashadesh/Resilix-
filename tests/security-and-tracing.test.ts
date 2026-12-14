import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemorySlidingWindowRateLimiter } from '../apps/api/src/rateLimiter.ts';
import { createApiKeyAuthenticator, hashApiKeySha256 } from '../apps/api/src/security.ts';
import { buildApiServer } from '../apps/api/src/server.ts';
import { processIngestionEvent } from '../apps/worker/src/processor.ts';
import {
  createLogger,
  getRecordedTraceSpans,
  resetRecordedTraceSpans,
} from '../packages/shared/src/index.ts';
import {
  InMemoryEventRepository,
  InMemoryIdempotencyStore,
  SpyQueueProducer,
} from './fakes.ts';

describe('RESILIX Security & Observability — W3C Trace Propagation, SHA-256 X-API-Key Auth, Sliding-Window Rate Limiter & Hardening', () => {
  let repository: InMemoryEventRepository;
  let idempotencyStore: InMemoryIdempotencyStore;
  let queueProducer: SpyQueueProducer;

  beforeEach(() => {
    repository = new InMemoryEventRepository();
    idempotencyStore = new InMemoryIdempotencyStore();
    queueProducer = new SpyQueueProducer();
    resetRecordedTraceSpans();
  });

  afterEach(() => {
    resetRecordedTraceSpans();
  });

  it('propagates incoming W3C traceparent from Fastify HTTP Ingest through BullMQ job metadata into Worker commit spans', async () => {
    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      checkPostgresHealth: async () => ({ ok: true, latencyMs: 1 }),
      logger: createLogger('resilix-trace-test', undefined, 'silent'),
    });
    await app.ready();

    const upstreamTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const upstreamParentSpanId = '00f067aa0ba902b7';
    const incomingTraceparent = `00-${upstreamTraceId}-${upstreamParentSpanId}-01`;

    const ingestRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/ingest',
      headers: {
        'idempotency-key': 'otel-propagation-key-001',
        traceparent: incomingTraceparent,
      },
      payload: {
        source_system: 'stripe-payments',
        event_type: 'order.paid',
        payload: {
          vendor_name: 'TraceCore Labs',
          document_id: 'TRC-1001',
          date: '2026-12-14',
          currency: 'INR',
          line_items: [
            { id: 'LI-1', description: 'Compute', qty: 2, unit_price: 50, amount: 100 },
          ],
          subtotal: 100,
          tax_amount: 0,
          grand_total: 100,
          raw_text: 'Invoice TRC-1001 issued by TraceCore Labs.',
        },
      },
    });

    expect(ingestRes.statusCode).toBe(202);
    const body = ingestRes.json();
    expect(body.trace_id).toBe(upstreamTraceId);
    expect(String(ingestRes.headers['traceparent'])).toContain(upstreamTraceId);

    // Verify BullMQ job metadata received the W3C traceparent carrier
    expect(queueProducer.enqueued).toHaveLength(1);
    const jobData = queueProducer.enqueued[0]!;
    expect(jobData.traceId).toBe(upstreamTraceId);
    expect(jobData.traceContext?.['traceparent']).toContain(upstreamTraceId);

    // Execute worker using the exact BullMQ job payload -> must join the SAME traceId!
    const outcome = await processIngestionEvent(jobData, {
      repository,
      workerId: 'resilix-worker-otel-01',
      logger: createLogger('worker-trace-test', undefined, 'silent'),
    });
    expect(outcome.finalStatus).toBe('SUCCEEDED');
    expect(outcome.traceId).toBe(upstreamTraceId);

    // Verify GET /api/v1/events/:id exposes trace_id and real spans spanning API -> Worker
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${body.event_id}`,
    });
    expect(detailRes.statusCode).toBe(200);
    const detailJson = detailRes.json();
    expect(detailJson.event.traceId).toBe(upstreamTraceId);

    const spanNames = (detailJson.trace_spans as Array<{ name: string; traceId: string }>).map(
      (s) => s.name
    );
    expect(spanNames).toContain('http.ingest');
    expect(spanNames).toContain('redis.idempotency_check');
    expect(spanNames).toContain('postgres.insert_event');
    expect(spanNames).toContain('bullmq.enqueue');
    expect(spanNames).toContain('worker.process_ingestion_event');
    expect(spanNames).toContain('worker.validate_and_heal');
    expect(spanNames).toContain('postgres.commit_transition');

    const allSpans = getRecordedTraceSpans(upstreamTraceId);
    expect(allSpans.every((s) => s.traceId === upstreamTraceId)).toBe(true);

    await app.close();
  });

  it('enforces SHA-256 constant-time X-API-Key auth on ingestion and DLQ mutations while keeping /health public', async () => {
    const validKey = 'resilix_live_test_key_9876543210';
    const validHash = hashApiKeySha256(validKey);

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      apiKeyAuthenticator: createApiKeyAuthenticator({
        apiKeyHashes: [validHash],
        requireAuth: true,
      }),
      checkPostgresHealth: async () => ({ ok: true, latencyMs: 1 }),
      logger: createLogger('resilix-auth-test', undefined, 'silent'),
    });
    await app.ready();

    // 1. /health stays public without X-API-Key
    const healthRes = await app.inject({ method: 'GET', url: '/health' });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json().security.api_key_enforced).toBe(true);
    // Helmet security header is present
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');

    // 2. Missing API key on POST /api/v1/events/ingest -> 401
    const missingKeyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/ingest',
      payload: {
        source_system: 'erp',
        event_type: 'invoice.created',
        payload: { vendor_name: 'Test', document_id: 'DOC-1' },
      },
    });
    expect(missingKeyRes.statusCode).toBe(401);

    // 3. Invalid API key -> 401
    const badKeyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/ingest',
      headers: { 'x-api-key': 'wrong-key' },
      payload: {
        source_system: 'erp',
        event_type: 'invoice.created',
        payload: { vendor_name: 'Test', document_id: 'DOC-1' },
      },
    });
    expect(badKeyRes.statusCode).toBe(401);

    // 4. Valid API key -> 202 Accepted
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/ingest',
      headers: {
        'x-api-key': validKey,
        'idempotency-key': 'auth-valid-key-1',
      },
      payload: {
        source_system: 'erp',
        event_type: 'invoice.created',
        payload: { vendor_name: 'Test', document_id: 'DOC-1' },
      },
    });
    expect(okRes.statusCode).toBe(202);

    // 5. Missing API key on DLQ mutation -> 401
    const unauthReplay = await app.inject({
      method: 'POST',
      url: '/api/v1/dlq/bulk-replay',
      payload: { dlq_ids: ['11111111-1111-4111-8111-111111111111'] },
    });
    expect(unauthReplay.statusCode).toBe(401);

    await app.close();
  });

  it('enforces sliding-window rate limits with X-RateLimit-Limit, X-RateLimit-Remaining, and Retry-After on 429', async () => {
    let fakeNow = 1_700_000_000_000;
    const rateLimiter = new InMemorySlidingWindowRateLimiter(
      { limit: 3, windowMs: 10_000 },
      () => fakeNow
    );

    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      rateLimiter,
      checkPostgresHealth: async () => ({ ok: true, latencyMs: 1 }),
      logger: createLogger('resilix-ratelimit-test', undefined, 'silent'),
    });
    await app.ready();

    const r1 = await app.inject({ method: 'GET', url: '/api/v1/metrics/summary' });
    expect(r1.statusCode).toBe(200);
    expect(r1.headers['x-ratelimit-limit']).toBe('3');
    expect(r1.headers['x-ratelimit-remaining']).toBe('2');

    const r2 = await app.inject({ method: 'GET', url: '/api/v1/metrics/summary' });
    expect(r2.statusCode).toBe(200);
    expect(r2.headers['x-ratelimit-remaining']).toBe('1');

    const r3 = await app.inject({ method: 'GET', url: '/api/v1/metrics/summary' });
    expect(r3.statusCode).toBe(200);
    expect(r3.headers['x-ratelimit-remaining']).toBe('0');

    // 4th request inside the 10-second sliding window -> 429 Too Many Requests + Retry-After
    const r4 = await app.inject({ method: 'GET', url: '/api/v1/metrics/summary' });
    expect(r4.statusCode).toBe(429);
    expect(r4.headers['x-ratelimit-limit']).toBe('3');
    expect(r4.headers['x-ratelimit-remaining']).toBe('0');
    expect(Number(r4.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Advance past sliding window -> quota recovers cleanly
    fakeNow += 10_500;
    const r5 = await app.inject({ method: 'GET', url: '/api/v1/metrics/summary' });
    expect(r5.statusCode).toBe(200);
    expect(r5.headers['x-ratelimit-remaining']).toBe('2');

    await app.close();
  });

  it('rejects oversized ingestion payloads exceeding bodyLimit with HTTP 413', async () => {
    const app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      bodyLimitBytes: 1024, // 1 KiB cap for test
      checkPostgresHealth: async () => ({ ok: true, latencyMs: 1 }),
      logger: createLogger('resilix-bodylimit-test', undefined, 'silent'),
    });
    await app.ready();

    const hugeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/ingest',
      payload: {
        source_system: 'bulk-client',
        event_type: 'document.upload',
        payload: {
          vendor_name: 'Large Corp',
          document_id: 'BIG-1',
          blob: 'X'.repeat(4096),
        },
      },
    });
    expect(hugeRes.statusCode).toBe(413);

    await app.close();
  });
});
