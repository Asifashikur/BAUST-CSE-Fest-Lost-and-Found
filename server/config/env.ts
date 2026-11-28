import crypto from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config();

const FALLBACK_SESSION_SECRET = crypto.randomBytes(32).toString('hex');

export interface PostgresEnvConfig {
  source: 'DATABASE_URL' | 'PG_VARS';
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  sslMode: 'disable' | 'require' | 'verify-full';
}

function isPlaceholder(value: string | undefined): boolean {
  if (!value) {
    return true;
  }
  const trimmed = value.trim();
  return (
    trimmed === '' ||
    trimmed.startsWith('MY_POSTGRES') ||
    trimmed === 'MY_DATABASE_URL'
  );
}

export function getMissingPostgresEnvVars(): string[] {
  const databaseUrl = process.env.DATABASE_URL;
  if (!isPlaceholder(databaseUrl)) {
    return [];
  }

  const required = ['PGHOST', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'] as const;
  const missing = required.filter((key) => isPlaceholder(process.env[key]));
  return missing.length > 0 ? ['DATABASE_URL (or PGHOST, PGDATABASE, PGUSER, PGPASSWORD)'] : [];
}

export function getPostgresConfig(): PostgresEnvConfig | null {
  const rawUrl = process.env.DATABASE_URL;
  if (!isPlaceholder(rawUrl)) {
    try {
      const parsed = new URL(rawUrl!.trim());
      if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
        throw new Error('DATABASE_URL must start with postgresql:// or postgres://');
      }
      const database = parsed.pathname.replace(/^\/+/, '');
      if (!parsed.hostname || !database || !parsed.username) {
        throw new Error('DATABASE_URL is missing host, database name, or username.');
      }
      const sslParam = (parsed.searchParams.get('sslmode') || '').toLowerCase();
      const sslMode: PostgresEnvConfig['sslMode'] =
        sslParam === 'disable'
          ? 'disable'
          : sslParam === 'verify-full'
            ? 'verify-full'
            : 'require';

      return {
        source: 'DATABASE_URL',
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 5432,
        database,
        user: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password || ''),
        sslMode,
      };
    } catch (error) {
      console.error(
        'Invalid DATABASE_URL configuration:',
        error instanceof Error ? error.message : 'parse failure'
      );
      return null;
    }
  }

  const missing = ['PGHOST', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'].filter((k) =>
    isPlaceholder(process.env[k])
  );
  if (missing.length > 0) {
    return null;
  }

  const parsedPort = Number(process.env.PGPORT || '5432');
  const sslRaw = (process.env.PGSSLMODE || 'disable').toLowerCase();
  const sslMode: PostgresEnvConfig['sslMode'] =
    sslRaw === 'require' || sslRaw === 'verify-full' ? sslRaw : 'disable';

  return {
    source: 'PG_VARS',
    host: process.env.PGHOST!.trim(),
    port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 5432,
    database: process.env.PGDATABASE!.trim(),
    user: process.env.PGUSER!.trim(),
    password: process.env.PGPASSWORD!,
    sslMode,
  };
}

export function getSessionSecret(): string {
  const configured = process.env.SESSION_SECRET;
  if (configured && configured.trim().length >= 32) {
    return configured.trim();
  }
  return FALLBACK_SESSION_SECRET;
}

export function getAppPort(): number {
  const port = Number(process.env.PORT || '3000');
  return Number.isFinite(port) && port > 0 ? port : 3000;
}
