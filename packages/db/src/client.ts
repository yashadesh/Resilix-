import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

/**
 * Lazy pg.Pool configured exclusively via structured SQL_* parameters
 * (compatible with both Cloud SQL Auth Proxy Unix sockets and Docker PostgreSQL TCP).
 * Never runs eager startup probes on module load.
 */
export const createPool = (): Pool => {
  if (!global._postgresPool) {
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

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle PostgreSQL pool client:', err.message);
    });
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db: NodePgDatabase<typeof schema> = drizzle(pool, { schema });

export async function closeDbPool(): Promise<void> {
  if (global._postgresPool) {
    await global._postgresPool.end();
    global._postgresPool = undefined;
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
