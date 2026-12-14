import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
  var _schemaBootstrapped: Promise<void> | undefined;
}

/**
 * Lazy pg.Pool supporting both structured SQL_* parameters (Cloud SQL Auth Proxy / Docker)
 * and standard connection strings (DATABASE_URL / POSTGRES_URL for Vercel, Neon, Supabase).
 * Never runs eager startup probes on module load.
 */
export const createPool = (): Pool => {
  if (!global._postgresPool) {
    const hasStructuredHost = Boolean(process.env['SQL_HOST']?.trim());
    const connectionString =
      process.env['DATABASE_URL']?.trim() || process.env['POSTGRES_URL']?.trim();

    if (!hasStructuredHost && connectionString) {
      const requiresSsl =
        /sslmode=(require|verify-ca|verify-full)/i.test(connectionString) ||
        process.env['PGSSLMODE'] === 'require' ||
        process.env['VERCEL'] === '1';

      global._postgresPool = new Pool({
        connectionString,
        ssl: requiresSsl ? { rejectUnauthorized: false } : undefined,
        max: Number(process.env['SQL_POOL_MAX'] ?? 5),
        connectionTimeoutMillis: 15_000,
      });
    } else {
      const portEnv = process.env['SQL_PORT'];
      const parsedPort = portEnv ? Number(portEnv) : undefined;

      global._postgresPool = new Pool({
        host: process.env['SQL_HOST'],
        port: parsedPort && Number.isFinite(parsedPort) ? parsedPort : undefined,
        user: process.env['SQL_USER'],
        password: process.env['SQL_PASSWORD'],
        database: process.env['SQL_DB_NAME'],
        max: Number(process.env['SQL_POOL_MAX'] ?? 10),
        connectionTimeoutMillis: 15_000,
      });
    }

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle PostgreSQL pool client:', err.message);
    });
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db: NodePgDatabase<typeof schema> = drizzle(pool, { schema });

/**
 * Idempotently bootstraps RESILIX tables and indexes on a fresh hosted PostgreSQL
 * database (e.g. Neon, Supabase, or Vercel Postgres) on first serverless invocation.
 */
export async function ensureDatabaseSchema(): Promise<void> {
  if (!global._schemaBootstrapped) {
    global._schemaBootstrapped = (async () => {
      await pool.query(`
        DO $$ BEGIN
          CREATE TYPE ingestion_status AS ENUM (
            'QUEUED', 'VALIDATING', 'PROCESSING', 'HEALING',
            'SUCCEEDED', 'DLQ_EXHAUSTED', 'QUARANTINED'
          );
        EXCEPTION
          WHEN duplicate_object THEN NULL;
        END $$;

        CREATE TABLE IF NOT EXISTS users (
          id SERIAL PRIMARY KEY,
          uid TEXT NOT NULL UNIQUE,
          email TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS ingestion_events (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          idempotency_key TEXT NOT NULL,
          source_system TEXT NOT NULL,
          event_type TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          sanitized_payload JSONB NOT NULL,
          raw_payload_encrypted TEXT NOT NULL,
          status ingestion_status NOT NULL DEFAULT 'QUEUED',
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          trace_id TEXT,
          last_error_code TEXT,
          last_error_reason TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE UNIQUE INDEX IF NOT EXISTS ingestion_events_idempotency_key_uidx
          ON ingestion_events (idempotency_key);
        CREATE INDEX IF NOT EXISTS ingestion_events_status_created_at_idx
          ON ingestion_events (status, created_at);
        CREATE INDEX IF NOT EXISTS ingestion_events_source_system_idx
          ON ingestion_events (source_system);
        CREATE INDEX IF NOT EXISTS ingestion_events_payload_hash_idx
          ON ingestion_events (payload_hash);
        CREATE INDEX IF NOT EXISTS ingestion_events_trace_id_idx
          ON ingestion_events (trace_id);

        CREATE TABLE IF NOT EXISTS event_audit_logs (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          event_id UUID NOT NULL REFERENCES ingestion_events(id) ON DELETE CASCADE,
          from_state TEXT,
          to_state TEXT NOT NULL,
          worker_id TEXT NOT NULL,
          latency_ms INTEGER NOT NULL DEFAULT 0,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS event_audit_logs_event_id_created_at_idx
          ON event_audit_logs (event_id, created_at);
        CREATE INDEX IF NOT EXISTS event_audit_logs_to_state_idx
          ON event_audit_logs (to_state);

        CREATE TABLE IF NOT EXISTS dead_letter_events (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          event_id UUID NOT NULL REFERENCES ingestion_events(id) ON DELETE CASCADE,
          failure_category TEXT NOT NULL,
          diagnostic_report JSONB NOT NULL,
          replayed_at TIMESTAMPTZ,
          resolved_by TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS dead_letter_events_event_id_idx
          ON dead_letter_events (event_id);
        CREATE INDEX IF NOT EXISTS dead_letter_events_failure_category_idx
          ON dead_letter_events (failure_category);
      `);
    })().catch((err) => {
      global._schemaBootstrapped = undefined;
      throw err;
    });
  }
  return global._schemaBootstrapped;
}

export async function closeDbPool(): Promise<void> {
  if (global._postgresPool) {
    await global._postgresPool.end();
    global._postgresPool = undefined;
    global._schemaBootstrapped = undefined;
  }
}

export async function checkDbHealth(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const start = Date.now();
  try {
    await pool.query('SELECT 1');
    return { ok: true, latencyMs: Date.now() - start };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: error instanceof Error ? error.message : 'PostgreSQL health check failed',
    };
  }
}
