# RESILIX — Infrastructure That Recovers.

> **Self-Healing Data Ingestion & Distributed Processing Platform.**

RESILIX is a self-healing data ingestion and distributed processing platform that helps developers build reliable event-driven systems through intelligent failure handling, automated retries, idempotent processing, dead-letter management and system observability.

Built with **TypeScript**, **Fastify**, **PostgreSQL 16 (Drizzle ORM)**, **Redis 7 + BullMQ**, **OpenTelemetry (W3C Trace Context)**, and **React + TanStack Query + Recharts**.

---

## 1. System Architecture & Data Flow

### ASCII Architecture Overview

```text
                       ┌────────────────────────────────────────────────────┐
                       │         RESILIX Web Console (React + Vite)         │
                       │  Command Center │ Event Simulator │ DLQ Workbench  │
                       │  TanStack Query │ Recharts │ Trace Waterfall UI    │
                       └─────────────────────────┬──────────────────────────┘
                                                 │ HTTPS / REST (X-API-Key, traceparent)
                                                 ▼
┌───────────────────────────────────────────────────────────────────────────────────────────┐
│                         apps/api — Fastify Hardened Ingestion API                         │
│  @fastify/helmet │ Strict CORS │ 1 MiB Cap │ SHA-256 X-API-Key │ Sliding-Window Limiter   │
│                                                                                           │
│  POST /api/v1/events/ingest                                                               │
│    1. Extract W3C traceparent -> start `http.ingest` span                                 │
│    2. `redis.idempotency_check` (Redis cache lookup + SET NX EX duplicate lock)           │
│    3. `postgres.insert_event` (TX: INSERT ON CONFLICT DO NOTHING + QUEUED audit log)      │
│    4. `bullmq.enqueue` (inject W3C traceparent/tracestate into job metadata)              │
└──────────────────┬─────────────────────────────┬────────────────────────────┬─────────────┘
                   │                             │                            │
                   ▼                             ▼                            ▼
     ┌──────────────────────────┐  ┌───────────────────────────┐  ┌─────────────────────────┐
     │         Redis 7          │  │       PostgreSQL 16       │  │     BullMQ Queue        │
     │  • Idempotency SET NX EX │  │   (Source of Truth)       │  │  • `resilix-ingestion`  │
     │  • Sorted-Set Sliding    │  │  • ingestion_events       │  │  • jobId = event.id     │
     │    Window Rate Limiter   │  │    (UNIQUE idempotency,   │  │  • Carries W3C          │
     │    (Atomic Lua Script)   │  │     indexed trace_id)     │  │    traceparent context  │
     └──────────────────────────┘  │  • event_audit_logs       │  └────────────┬────────────┘
                                   │    (Immutable ledger)     │               │
                                   │  • dead_letter_events     │               ▼
                                   └─────────────▲─────────────┘  ┌─────────────────────────┐
                                                 │                │ apps/worker — BullMQ    │
                                                 │                │ Consumer Pool           │
                                                 │                │  • Extracts W3C context │
                                                 └────────────────┤  • `worker.validate_    │
                                    `postgres.commit_transition`  │     and_heal`           │
                                                                  │  • Bounded retries +    │
                                                                  │    Full-Jitter Backoff  │
                                                                  │  • SIGTERM Drain        │
                                                                  └─────────────────────────┘
```

### Mermaid End-to-End Trace & State Machine Flow

```mermaid
flowchart LR
    C[Client / Simulator] -->|POST /api/v1/events/ingest + traceparent| API[Fastify API]
    API -->|Sliding-Window Lua| RL[(Redis Rate Limiter)]
    RL -->|429 + Retry-After| C
    API -->|SET NX EX| R[(Redis Idempotency)]
    API -->|INSERT ON CONFLICT DO NOTHING| PG[(PostgreSQL 16)]
    API -->|Enqueue w/ traceparent| Q[[BullMQ Queue]]
    Q --> W[Worker Pool]
    W -->|Extract traceparent| V{Deterministic Validator}
    V -->|Clean| OK[SUCCEEDED]
    V -->|Recoverable Drift / Transient| H[HEALING: Repair + Full-Jitter Retry <= 3]
    H -->|Repaired & Committed| OK
    H -->|Max Attempts Exhausted| DLQ[DLQ_EXHAUSTED -> dead_letter_events]
    V -->|Security Threat / Missing Invariant| QRN[QUARANTINED: 0 Retries -> dead_letter_events]
    DLQ -->|PATCH payload + POST replay| Q
    QRN -->|PATCH payload + POST replay| Q
```

---

## 2. Delivery Semantics & Idempotency Trade-Offs

True distributed **exactly-once delivery** across independent network boundaries (HTTP client -> Redis -> PostgreSQL -> BullMQ -> Worker -> Downstream sink) is impossible in the presence of network partitions and mid-flight crashes (the Two Generals Problem).

Instead, RESILIX honestly guarantees **at-least-once processing with transactional idempotent deduplication** (`delivery_guarantee: "at_least_once_with_idempotent_deduplication"`), enforced across three defense-in-depth layers:

1. **Fast-Path Redis Lock & Record Cache (`SET NX EX`)**: Absorbs concurrent duplicate bursts and short-circuits repeated `Idempotency-Key` retries in sub-millisecond memory latency without hammering PostgreSQL.
2. **PostgreSQL Authoritative Uniqueness (`UNIQUE INDEX` + `ON CONFLICT DO NOTHING`)**: Even if Redis evicts keys, restarts, or two requests race across replicas, PostgreSQL guarantees **strictly one canonical `ingestion_events` row** per `idempotency_key` (or deterministic SHA-256 canonical payload hash when no header is supplied).
3. **Queue & Worker Idempotency (`jobId = event.id` + Terminal-State Guard)**: BullMQ deduplicates active jobs by `event.id`, and the worker refuses to re-process any event already in a terminal state (`SUCCEEDED`, `QUARANTINED`, `DLQ_EXHAUSTED`) during at-least-once redelivery.

---

## 3. Failure Taxonomy: `TRANSIENT` vs. `PERMANENT`

Every event passing through `apps/worker/src/processor.ts` is evaluated by the pure deterministic rule engine (`packages/shared/src/healing.ts`):

| Failure Class | Trigger Examples | Worker Action | Retry Policy | Destination |
|---|---|---|---|---|
| **`TRANSIENT` (Recoverable)** | Non-ISO dates (`14/12/2026`), currency format drift (`₹` / `Rs.`), string-formatted numbers (`"₹1,450.00"`), line-item / subtotal / grand-total arithmetic skew, downstream timeouts | Transitions to `HEALING`, applies deterministic normalization/math repairs, and re-commits | Bounded retries (`max_attempts <= 3`) with **Exponential Backoff + Full Jitter** (`random(minDelay, min(maxDelay, base * 2^(attempt-1)))`) | `SUCCEEDED` on recovery, or `DLQ_EXHAUSTED` after retry budget exhaustion |
| **`PERMANENT` (Non-Retryable)** | Prompt/SQL/XSS injection signatures, missing mandatory `vendor_name` / `document_id` invariants, source-grounding hallucinations, negative quantities, unrecognized currency codes | Immediately transitions to `QUARANTINED` with full `diagnostic_report` | **0 retries** (retries explicitly bypassed and logged in `event_audit_logs`) | `QUARANTINED` + `dead_letter_events` awaiting operator triage & inline payload patching |

---

## 4. Distributed Tracing & Security Hardening

- **End-to-End W3C OpenTelemetry Tracing (`traceparent`)**:
  - Incoming `traceparent` headers are extracted at `POST /api/v1/events/ingest` (`http.ingest` -> `redis.idempotency_check` -> `postgres.insert_event` -> `bullmq.enqueue`).
  - Active W3C `traceparent` / `tracestate` context is injected into BullMQ job metadata and extracted inside `apps/worker/src/processor.ts` (`worker.process_ingestion_event` -> `worker.validate_and_heal` -> `worker.deterministic_repair` -> `postgres.commit_transition`).
  - `trace_id` is indexed on `ingestion_events` in PostgreSQL and rendered in the **Trace Span Waterfall Visualizer** inside the Event Inspector Drawer.
- **SHA-256 Constant-Time API Key Auth (`X-API-Key`)**:
  - Configured via `RESILIX_API_KEYS` (hashed at boot) or pre-hashed `RESILIX_API_KEY_HASHES` (64-char SHA-256 hex digests).
  - Verified with `crypto.timingSafeEqual` on all ingestion and DLQ mutation routes while keeping `/health` public.
- **Atomic Sliding-Window Rate Limiter**:
  - Implemented as an atomic Redis Sorted-Set Lua script (`ZREMRANGEBYSCORE` + `ZCARD` + `ZADD` + `PEXPIRE`) returning `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on `429 Too Many Requests`.
- **Transport & Payload Defenses**:
  - `@fastify/helmet` security headers, strict origin allowlist CORS (`CORS_ALLOWED_ORIGINS` — never `*`), `1 MiB` JSON payload size cap (`413 Payload Too Large`), Pino secret redaction, and AES-256-GCM raw payload protection at rest.

---

## 5. Monorepo Structure

```text
├── apps/
│   ├── api/                 # Fastify REST API, SHA-256 auth, Redis sliding-window limiter, Dockerfile
│   ├── worker/              # BullMQ consumer pool, deterministic self-healing processor, Dockerfile
│   └── web/                 # React + Vite + TanStack Query + Recharts dashboard, Nginx Dockerfile
├── packages/
│   ├── db/                  # Drizzle PostgreSQL schema, SQL migrations, SQL metrics & DLQ repository
│   └── shared/              # Zod contracts, W3C OTel tracing, deterministic healing, backoff, Pino redaction
├── public/
│   ├── favicon.svg          # RESILIX geometric recovery brand mark
│   └── manifest.webmanifest # Web App Manifest
├── tests/
│   ├── idempotency.test.ts          # Concurrent idempotency, SHA-256 fallback, Zod boundaries
│   ├── worker-healing.test.ts       # Permanent quarantine vs. transient healing & DLQ exhaustion
│   ├── backoff-and-logging.test.ts  # Full-jitter bounds & Pino secret redaction
│   ├── dlq-api.test.ts              # DLQ listing, inline payload PATCH, single & bulk replay
│   ├── security-and-tracing.test.ts # X-API-Key auth, sliding-window 429, body cap, W3C traceparent
│   ├── web-dashboard.test.tsx       # RTL tests for loading/empty/error states, DLQ flow, theme, waterfall
│   └── load/
│       ├── ingestion-burst.js       # k6 sustained + spike ingestion benchmark
│       └── idempotency-storm.js     # k6 concurrent idempotency collision chaos test
├── docker-compose.yml       # PostgreSQL 16, Redis 7, API, Worker, and Web stack
└── .github/workflows/ci.yml # Typecheck, Vitest, Vite build & Drizzle migration verification
```

---

## 6. Local Setup, Migrations, Testing & `k6` Benchmarks

### Prerequisites
- Node.js 22+
- Docker & Docker Compose v2
- [k6](https://k6.io/docs/get-started/installation/) (for load & chaos tests)

### 1. Configure Environment
```bash
cp .env.example .env
# Set SQL_ADMIN_PASSWORD, SQL_PASSWORD, PAYLOAD_ENCRYPTION_KEY, and optionally RESILIX_API_KEYS
```

### 2. Start the Production Stack via Docker Compose
```bash
docker compose up --build -d
```
Services exposed locally:
- **RESILIX Web Console**: `http://localhost:8080`
- **Fastify API**: `http://localhost:4000` (`GET /health` is public)
- **PostgreSQL 16**: `localhost:5432`
- **Redis 7**: `localhost:6379`

### 3. Apply Drizzle PostgreSQL Migrations
```bash
npm run db:migrate
# Or generate new migrations after editing packages/db/src/schema.ts:
npm run db:generate
```

### 4. Run Typecheck, Full Vitest Suite, Production Build & Automated E2E Verifier
```bash
npm run lint
npm run test:all
npm run build
npm run verify:e2e
```

### 5. Multi-Format File Ingestion (`POST /api/v1/files/ingest`)
RESILIX accepts **PDF invoices (`.pdf`)**, **CSV transaction batches (`.csv`)**, **JSON webhooks (`.json`)**, and **Receipt/Invoice Images (`.png`, `.jpg`)** behind a unified `IngestionSourceAdapter` registry with strict MIME/magic-byte validation, `FILE_UPLOAD_MAX_BYTES` size caps (default 10 MiB), SHA-256 raw-byte fingerprinting, and W3C `traceparent` tracing:

```bash
# 1. Upload a PDF invoice (extracts text, scans hidden 3 Tr / zero-width prompt injections)
curl -X POST http://localhost:3000/api/v1/files/ingest \
  -H "X-API-Key: your-dev-key" \
  -F "file=@invoice_cloud_services.pdf;type=application/pdf" \
  -F "source_system=erp-pdf"

# 2. Upload a messy CSV ledger (heals ₹ currency symbols, DD/MM/YYYY dates & isolates bad rows)
curl -X POST http://localhost:3000/api/v1/files/ingest \
  -H "X-API-Key: your-dev-key" \
  -F "file=@settlement_batch_messy.csv;type=text/csv" \
  -F "source_system=settlement-batch"

# 3. Upload a JSON webhook file twice (2nd upload returns 200 idempotent_replay: true)
curl -X POST http://localhost:3000/api/v1/files/ingest \
  -F "file=@payment_webhook_duplicate.json;type=application/json"

# 4. Upload a receipt PNG/JPG image (server-side Gemini Vision OCR -> deterministic verification)
curl -X POST http://localhost:3000/api/v1/files/ingest \
  -F "file=@receipt.png;type=image/png" \
  -F "source_system=expense-mobile"
```

### 6. Live Testing & Interview Walkthrough Guide
1. **Open the RESILIX Command Center** (`http://localhost:3000` in dev or `http://localhost:8080` in Docker). Click **"How It Works"** in the header for a plain-English pipeline overview.
2. **Clean PDF Fast Path:** Click **Run** on *Clean Financial Invoice* (`invoice_cloud_services.pdf`) — watch the live 5-step stepper complete on Attempt 1 (`SUCCEEDED`), then click **Inspect Trace** to view Source Document Metadata and the W3C Trace Waterfall.
3. **Messy CSV Self-Healing:** Click **Run** on *Messy CSV Batch* (`settlement_batch_messy.csv`) — observe `VALIDATING → HEALING → SUCCEEDED`, then open **Payload Diff** in the Inspector Drawer to show `₹ → INR`, `14/12/2026 → 2026-12-14`, and repaired row/subtotal arithmetic.
4. **SHA-256 Duplicate Proof:** Click **Run** on *Duplicate Payment Webhook* (`payment_webhook_duplicate.json`) — it uploads the identical file twice and confirms `idempotent_replay: true` with zero duplicate ledger rows.
5. **Security Quarantine & Visual DLQ Fix:** Click **Run** on *Tampered Invoice (Poison Pill)* (`tampered_invoice.pdf`) — hidden `3 Tr` prompt injection triggers instant `QUARANTINED` (0 retries). Click **Fix in DLQ**, switch to **Visual Form**, click **Auto-Clean Payload** (or **Recalculate Totals**), and click **Save & Replay** to watch it recover to `SUCCEEDED`.

### 7. Run Executable `k6` Load & Chaos Tests
> **Note:** Benchmark numbers depend on host CPU, PostgreSQL IOPS, and `RATE_LIMIT_MAX` settings. Run the commands below against your local Docker Compose stack to capture real measurements on your hardware:

```bash
# 1. Sustained & spike ingestion burst (verifies p95/p99 latency, 429 Retry-After, and zero 5xx)
k6 run -e BASE_URL=http://localhost:4000 -e API_KEY=your-dev-key tests/load/ingestion-burst.js

# 2. Concurrent idempotency storm (25 VUs x 4 iterations sharing 1 Idempotency-Key -> verifies strictly 1 Postgres row)
k6 run -e BASE_URL=http://localhost:4000 -e API_KEY=your-dev-key tests/load/idempotency-storm.js
```

