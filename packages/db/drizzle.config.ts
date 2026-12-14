import { defineConfig } from 'drizzle-kit';
import * as dotenv from 'dotenv';

dotenv.config();

const sqlHost = process.env['SQL_HOST'] ?? 'localhost';
const sqlPort = Number(process.env['SQL_PORT'] ?? 5432);
const sqlDbName = process.env['SQL_DB_NAME'] ?? 'resilix';
const user = process.env['SQL_ADMIN_USER'] ?? process.env['SQL_USER'] ?? 'postgres';
const password = process.env['SQL_ADMIN_PASSWORD'] ?? process.env['SQL_PASSWORD'] ?? 'postgres';

export default defineConfig({
  schema: './packages/db/src/schema.ts',
  out: './packages/db/migrations',
  dialect: 'postgresql',
  schemaFilter: ['public'],
  dbCredentials: {
    host: sqlHost,
    port: Number.isFinite(sqlPort) ? sqlPort : 5432,
    user,
    password,
    database: sqlDbName,
    ssl: false,
  },
  verbose: true,
});
