import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApiServer } from '../apps/api/src/server.ts';
import { createLogger } from '../packages/shared/src/index.ts';
import {
  InMemoryEventRepository,
  InMemoryIdempotencyStore,
  SpyQueueProducer,
} from './fakes.ts';

describe('RESILIX Fastify API — Idempotency, Validation & Observability', () => {
  let repository: InMemoryEventRepository;
  let idempotencyStore: InMemoryIdempotencyStore;
  let queueProducer: SpyQueueProducer;
  let app: ReturnType<typeof buildApiServer>;

  beforeEach(async () => {
    repository = new InMemoryEventRepository();
    idempotencyStore = new InMemoryIdempotencyStore();
    queueProducer = new SpyQueueProducer();

    app = buildApiServer({
      repository,
      idempotencyStore,
      queueProducer,
      checkPostgresHealth: async () => ({ ok: true, latencyMs: 2 }),
      logger: createLogger('resilix-api-test', undefined, 'silent'),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('deduplicates concurrent identical requests using Idempotency-Key without enqueuing duplicate BullMQ jobs', async () => {
    const body = {
      source_system: 'erp-billing',
      event_type: 'invoice.ingested',
      payload: {
        vendor_name: 'Helios Cloud Inc.',
        document_id: 'INV-2026-9901',
        currency: 'INR',
        date: '2026-12-14',
        subtotal: 500,
        tax_amount: 40,
        grand_total: 540,
      },
    };

    const [first, second, third] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/events/ingest',
        headers: { 'idempotency-key': 'idem-key-concurrent-001' },
        payload: body,
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/events/ingest',
        headers: { 'idempotency-key': 'idem-key-concurrent-001' },
        payload: body,
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/events/ingest',
        headers: { 'idempotency-key': 'idem-key-concurrent-001' },
        payload: body,
      }),
    ]);

    const responses = [first, second, third].map((r) => ({
      statusCode: r.statusCode,
      body: r.json(),
    }));

    // Exactly one request creates the record (202); the others replay (200)
    const createdCount = responses.filter((r) => r.body.idempotent_replay === false).length;
    const replayedCount = responses.filter((r) => r.body.idempotent_replay === true).length;

    expect(createdCount).toBe(1);
    expect(replayedCount).toBe(2);

    // Every response references the exact same canonical event_id
    const uniqueEventIds = new Set(responses.map((r) => r.body.event_id));
    expect(uniqueEventIds.size).toBe(1);

    // PostgreSQL has strictly 1 row and BullMQ received strictly 1 job
    expect(repository.events.size).toBe(1);
    expect(queueProducer.enqueued).toHaveLength(1);
    expect(responses[0]!.body.delivery_guarantee).toBe(
      'at_least_once_with_idempotent_deduplication'
    );
  });

  it('derives a deterministic SHA-256 fallback idempotency key when header is omitted', async () => {
    const payloadA = {
      source_system: 'webhook-stripe',
      event_type: 'receipt.created',
      payload: { document_id: 'RCPT-10', vendor_name: 'Acme', total: 100 },
    };
    // Equivalent object with keys in different order
    const payloadB = {
      source_system: 'webhook-stripe',
      event_type: 'receipt.created',
      payload: { total: 100, vendor_name: 'Acme', document_id: 'RCPT-10' },
    };

    const res1 = await app.inject({
      method: 'POST',
      url: '/api/v1/events/ingest',
      payload: payloadA,
    });
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/v1/events/ingest',
      payload: payloadB,
    });

    expect(res1.statusCode).toBe(202);
    expect(res2.statusCode).toBe(200);
    expect(res1.json().idempotency_key).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(res2.json().event_id).toBe(res1.json().event_id);
    expect(res2.json().idempotent_replay).toBe(true);
    expect(queueProducer.enqueued).toHaveLength(1);
  });

  it('rejects invalid payloads at the Fastify Zod boundary with HTTP 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/events/ingest',
      payload: {
        source_system: 'bad source with spaces!',
        event_type: '',
        payload: {},
      },
    });

    expect(res.statusCode).toBe(400);
    expect(queueProducer.enqueued).toHaveLength(0);
  });

  it('serves paginated events, chronological event detail, real SQL metrics summary, and health checks', async () => {
    const ingestRes = await app.inject({
      method: 'POST',
      url: '/api/v1/events/ingest',
      headers: { 'idempotency-key': 'idem-query-test-42' },
      payload: {
        source_system: 'sap-finance',
        event_type: 'ledger.entry',
        payload: { vendor_name: 'Kestrel Labs', document_id: 'DOC-42', grand_total: 250 },
      },
    });
    const eventId = ingestRes.json().event_id as string;

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/events?source_system=sap-finance&idempotency_key=query-test',
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().items).toHaveLength(1);
    expect(listRes.json().pagination.total).toBe(1);

    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/events/${eventId}`,
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().event.id).toBe(eventId);
    expect(detailRes.json().audit_logs).toHaveLength(1);
    expect(detailRes.json().audit_logs[0].toState).toBe('QUEUED');

    const metricsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/metrics/summary',
    });
    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.json().total_events).toBe(1);
    expect(metricsRes.json().status_counts.QUEUED).toBe(1);

    const healthOk = await app.inject({ method: 'GET', url: '/health' });
    expect(healthOk.statusCode).toBe(200);
    expect(healthOk.json().status).toBe('ok');

    // Simulate Redis failure -> /health returns 503 degraded
    idempotencyStore.healthy = false;
    const healthDegraded = await app.inject({ method: 'GET', url: '/health' });
    expect(healthDegraded.statusCode).toBe(503);
    expect(healthDegraded.json().status).toBe('degraded');
  });
});
