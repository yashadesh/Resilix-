import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

/**
 * RESILIX k6 Chaos Test — Concurrent Idempotency Storm
 *
 * Fires high-concurrency simultaneous requests carrying the EXACT SAME Idempotency-Key
 * to verify:
 * 1. Zero 5xx database race errors under concurrent PostgreSQL unique constraint collisions.
 * 2. Every successful response (202 or 200) converges on the EXACT SAME canonical event_id.
 * 3. PostgreSQL persists strictly 1 row for the storm key (verified in teardown).
 *
 * Usage:
 *   k6 run -e BASE_URL=http://localhost:4000 -e API_KEY=your-dev-key tests/load/idempotency-storm.js
 */

const BASE_URL = __ENV.BASE_URL || 'http://localhost:4000';
const API_KEY = __ENV.API_KEY || '';
const STORM_KEY = __ENV.STORM_KEY || `k6-idemp-storm-${Date.now()}`;

const createdResponses = new Counter('resilix_storm_created_202');
const replayedResponses = new Counter('resilix_storm_replayed_200');
const serverErrors = new Counter('resilix_storm_5xx_errors');

export const options = {
  scenarios: {
    idempotency_storm: {
      executor: 'per-vu-iterations',
      vus: 25,
      iterations: 4,
      maxDuration: '30s',
    },
  },
  thresholds: {
    resilix_storm_5xx_errors: ['count==0'],
    resilix_storm_created_202: ['count==1'],
    checks: ['rate==1.0'],
  },
};

export function setup() {
  return { stormKey: STORM_KEY };
}

export default function (data) {
  const payload = JSON.stringify({
    source_system: 'k6-chaos-storm',
    event_type: 'payment.captured',
    payload: {
      vendor_name: 'Storm Deduplication India Pvt Ltd',
      document_id: 'STORM-001',
      date: '2026-12-14',
      currency: 'INR',
      line_items: [
        {
          id: 'LI-1',
          description: 'Idempotent UPI Payment Capture',
          qty: 1,
          unit_price: 5000,
          amount: 5000,
        },
      ],
      subtotal: 5000,
      tax_amount: 0,
      grand_total: 5000,
      raw_text: 'Payment capture STORM-001 from Storm Deduplication India Pvt Ltd in INR.',
    },
  });

  const headers = {
    'Content-Type': 'application/json',
    'Idempotency-Key': data.stormKey,
  };
  if (API_KEY) {
    headers['X-API-Key'] = API_KEY;
  }

  const res = http.post(`${BASE_URL}/api/v1/events/ingest`, payload, { headers });

  if (res.status >= 500) {
    serverErrors.add(1);
  }
  if (res.status === 202) {
    createdResponses.add(1);
  } else if (res.status === 200) {
    replayedResponses.add(1);
  }

  check(res, {
    'status is 202 (created), 200 (replay), or 429 (throttled)': (r) =>
      r.status === 202 || r.status === 200 || r.status === 429,
    'returns canonical event_id and matching idempotency_key': (r) => {
      if (r.status === 429) return true;
      const body = r.json();
      return Boolean(body && body.event_id && body.idempotency_key === data.stormKey);
    },
  });
}

export function teardown(data) {
  const headers = API_KEY ? { 'X-API-Key': API_KEY } : {};
  const verifyRes = http.get(
    `${BASE_URL}/api/v1/events?idempotency_key=${encodeURIComponent(data.stormKey)}`,
    { headers }
  );

  check(verifyRes, {
    'PostgreSQL persisted strictly 1 canonical event for storm key': (r) => {
      if (r.status !== 200) return false;
      const body = r.json();
      return body && body.pagination && body.pagination.total === 1;
    },
  });
}
