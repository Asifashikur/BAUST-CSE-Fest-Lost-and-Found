import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { getMissingPostgresEnvVars, getPostgresConfig } from '../config/env.ts';
import type { DatabaseHealthReport } from '../types/database.ts';

export type PgClientLike = PoolClient;
export type PgPoolLike = Pool;
export type QueryResultLike<T extends QueryResultRow = QueryResultRow> = QueryResult<T>;

export const REQUIRED_TABLES = [
  'users',
  'participants',
  'volunteers',
  'staff',
  'roles',
  'permissions',
  'role_permissions',
  'user_roles',
  'locations',
  'item_categories',
  'lost_items',
  'found_items',
  'item_matches',
  'claims',
  'verifications',
  'handovers',
  'notifications',
  'audit_logs',
] as const;

export class DatabaseUnavailableError extends Error {
  public readonly statusCode = 503;
  public readonly missingEnvVars: string[];
  public readonly driverAvailable: boolean;

  constructor(
    message: string,
    options: { missingEnvVars?: string[]; driverAvailable?: boolean; cause?: unknown } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = 'DatabaseUnavailableError';
    this.missingEnvVars = options.missingEnvVars ?? [];
    this.driverAvailable = options.driverAvailable ?? true;
  }
}

declare global {
  var __baustPgPool: Pool | undefined;
}

export async function getPool(): Promise<Pool> {
  const missingEnvVars = getMissingPostgresEnvVars();
  const config = getPostgresConfig();
  if (!config || missingEnvVars.length > 0) {
    throw new DatabaseUnavailableError(
      `PostgreSQL is not configured. Missing: ${missingEnvVars.join(', ')}`,
      { missingEnvVars, driverAvailable: true }
    );
  }

  if (globalThis.__baustPgPool) {
    return globalThis.__baustPgPool;
  }

  const pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    ssl:
      config.sslMode === 'disable'
        ? false
        : { rejectUnauthorized: true },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });

  pool.on('error', (err: Error) => {
    console.error('Unexpected error on idle PostgreSQL pool client:', err.message);
  });

  globalThis.__baustPgPool = pool;
  return pool;
}

export async function dbQuery<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = []
): Promise<QueryResult<T>> {
  const pool = await getPool();
  return pool.query<T>(sql, params);
}

export async function withTransaction<T>(
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  const pool = await getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Transaction rollback failed:', rollbackError);
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function checkDatabaseHealth(): Promise<DatabaseHealthReport> {
  const missingEnvVars = getMissingPostgresEnvVars();
  const config = getPostgresConfig();

  if (!config || missingEnvVars.length > 0) {
    return {
      connected: false,
      configured: false,
      driverAvailable: true,
      missingEnvVars:
        missingEnvVars.length > 0
          ? missingEnvVars
          : ['DATABASE_URL (valid PostgreSQL URI)'],
      serverVersion: null,
      schemaReady: false,
      tableCount: 0,
      existingTables: [],
      missingTables: [...REQUIRED_TABLES],
      message: 'PostgreSQL credentials are missing or invalid in server environment.',
    };
  }

  try {
    const pool = await getPool();
    const versionRes = await pool.query<{ version: string }>('SELECT version() AS version');
    const tablesRes = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name ASC`
    );

    const existingTables = tablesRes.rows.map((r) => r.table_name);
    const existingSet = new Set(existingTables);
    const missingTables = REQUIRED_TABLES.filter((t) => !existingSet.has(t));
    const schemaReady = missingTables.length === 0;

    let schemaDetails: DatabaseHealthReport['schemaDetails'];
    if (schemaReady) {
      const [fkRes, idxRes, trgRes, viewRes, seedRes] = await Promise.all([
        pool.query<{ count: string }>(
          `SELECT COUNT(*)::TEXT AS count
           FROM information_schema.table_constraints
           WHERE table_schema = 'public' AND constraint_type = 'FOREIGN KEY'`
        ),
        pool.query<{ count: string }>(
          `SELECT COUNT(*)::TEXT AS count
           FROM pg_indexes
           WHERE schemaname = 'public'`
        ),
        pool.query<{ count: string }>(
          `SELECT COUNT(*)::TEXT AS count
           FROM information_schema.triggers
           WHERE trigger_schema = 'public'`
        ),
        pool.query<{ table_name: string }>(
          `SELECT table_name
           FROM information_schema.views
           WHERE table_schema = 'public'
           ORDER BY table_name ASC`
        ),
        pool.query<{
          roles: string;
          permissions: string;
          role_permissions: string;
          categories: string;
          locations: string;
        }>(
          `SELECT
             (SELECT COUNT(*) FROM roles)::TEXT AS roles,
             (SELECT COUNT(*) FROM permissions)::TEXT AS permissions,
             (SELECT COUNT(*) FROM role_permissions)::TEXT AS role_permissions,
             (SELECT COUNT(*) FROM item_categories)::TEXT AS categories,
             (SELECT COUNT(*) FROM locations)::TEXT AS locations`
        ),
      ]);

      const s = seedRes.rows[0];
      schemaDetails = {
        foreignKeyCount: Number(fkRes.rows[0]?.count ?? '0'),
        indexCount: Number(idxRes.rows[0]?.count ?? '0'),
        triggerCount: Number(trgRes.rows[0]?.count ?? '0'),
        views: viewRes.rows.map((r) => r.table_name),
        seedCounts: {
          roles: Number(s?.roles ?? '0'),
          permissions: Number(s?.permissions ?? '0'),
          rolePermissions: Number(s?.role_permissions ?? '0'),
          categories: Number(s?.categories ?? '0'),
          locations: Number(s?.locations ?? '0'),
        },
      };
    }

    return {
      connected: true,
      configured: true,
      driverAvailable: true,
      missingEnvVars: [],
      serverVersion: versionRes.rows[0]?.version ?? null,
      schemaReady,
      tableCount: existingTables.length,
      existingTables,
      missingTables,
      schemaDetails,
      message: schemaReady
        ? `Connected to PostgreSQL and verified all ${REQUIRED_TABLES.length} schema tables.`
        : `Connected to PostgreSQL, but ${missingTables.length} required table(s) do not exist yet.`,
    };
  } catch (error) {
    const sanitizedMessage =
      error instanceof Error
        ? error.message.replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[REDACTED_URI]')
        : 'PostgreSQL connection failed.';
    return {
      connected: false,
      configured: true,
      driverAvailable: true,
      missingEnvVars: [],
      serverVersion: null,
      schemaReady: false,
      tableCount: 0,
      existingTables: [],
      missingTables: [...REQUIRED_TABLES],
      message: `PostgreSQL connection failed: ${sanitizedMessage}`,
    };
  }
}
