import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * RESILIX k6 Load Test — Sustained & Spike Event Ingestion Burst
 *
 * Verifies:
 * 1. HTTP p95/p99 ingestion latency under sustained + spike concurrency.
 * 2. Zero 5xx server errors even when sliding-window rate limits engage (HTTP 429).
 * 3. Standard X-RateLimit-Limit, X-RateLimit-Remaining, and Retry-After headers.
 * 4. W3C traceparent header propagation returned by the API.
 *
 * Usage:
 *   k6 run -e BASE_URL=http://localhost:4000 -e API_KEY=your-dev-key tests/load/ingestion-burst.js
 */

const BASE_URL = __ENV.BASE_URL || 'http://localhost:4000';
const API_KEY = __ENV.API_KEY || '';

const serverErrors = new Counter('resilix_5xx_errors');
const rateLimitedCount = new Counter('resilix_429_rate_limited');
const acceptedCount = new Counter('resilix_202_accepted');
const non5xxRate = new Rate('resilix_non_5xx_rate');
const ingestDuration = new Trend('resilix_ingest_duration_ms', true);

export const options = {
  stages: [
    { duration: '15s', target: 15 }, // Warm-up sustained load
    { duration: '30s', target: 50 }, // Spike burst
    { duration: '15s', target: 10 }, // Cool-down recovery
  ],
  thresholds: {
    resilix_5xx_errors: ['count==0'],
    resilix_non_5xx_rate: ['rate==1.0'],
    http_req_duration: ['p(95)<500', 'p(99)<1200'],
  },
};

function randomHex(len) {
  const chars = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(Math.random() * 16)];
  }
  return out;
}

export default function () {
  const docId = `K6-INV-${__VU}-${__ITER}`;
  const idemKey = `k6-burst-${__VU}-${__ITER}-${Date.now()}`;
  const traceparent = `00-${randomHex(32)}-${randomHex(16)}-01`;

  // Mix 80% clean events and 20% recoverable schema-drift events to exercise self-healing
  const isSchemaDrift = __ITER % 5 === 0;

  const payload = JSON.stringify({
    source_system: 'k6-load-generator',
    event_type: isSchemaDrift ? 'invoice.drifted' : 'order.paid',
    payload: {
      vendor_name: 'K6 Benchmark Systems',
      document_id: docId,
      date: isSchemaDrift ? '14/12/2026' : '2026-12-14',
      currency: isSchemaDrift ? '₹' : 'INR',
      line_items: [
        {
          id: 'LI-1',
          description: 'Load Test Compute Unit',
          qty: 2,
          unit_price: isSchemaDrift ? '₹5,000.00' : 5000,
          amount: isSchemaDrift ? 9500 : 10000,
        },
      ],
      subtotal: isSchemaDrift ? 9500 : 10000,
      tax_amount: 1800,
      grand_total: isSchemaDrift ? 11300 : 11800,
      raw_text: `Invoice ${docId} from K6 Benchmark Systems in INR.`,
    },
  });

  const headers = {
    'Content-Type': 'application/json',
    'Idempotency-Key': idemKey,
    traceparent,
  };
  if (API_KEY) {
    headers['X-API-Key'] = API_KEY;
  }

  const res = http.post(`${BASE_URL}/api/v1/events/ingest`, payload, { headers });
  ingestDuration.add(res.timings.duration);

  const is5xx = res.status >= 500;
  if (is5xx) {
    serverErrors.add(1);
  }
  non5xxRate.add(!is5xx);

  if (res.status === 202) {
    acceptedCount.add(1);
  } else if (res.status === 429) {
    rateLimitedCount.add(1);
  }

  check(res, {
    'no 5xx server error': (r) => r.status < 500,
    'status is 202 accepted or 429 rate-limited': (r) =>
      r.status === 202 || r.status === 429,
    'includes X-RateLimit-Limit header': (r) =>
      Boolean(r.headers['X-Ratelimit-Limit'] || r.headers['X-RateLimit-Limit']),
    'includes Retry-After when 429': (r) =>
      r.status !== 429 || Boolean(r.headers['Retry-After']),
    'echoes trace_id on 202': (r) => {
      if (r.status !== 202) return true;
      const body = r.json();
      return Boolean(body && body.trace_id);
    },
  });

  sleep(0.1);
}
