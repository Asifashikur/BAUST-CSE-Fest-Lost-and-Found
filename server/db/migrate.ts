import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, REQUIRED_TABLES } from './pool.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '../../db/migrations');

const MIGRATION_FILES = [
  '001_initial_schema.sql',
  '002_indexes_and_views.sql',
  '003_triggers_and_rbac_seed.sql',
  '004_search_history_and_others_category.sql',
] as const;

export interface MigrationRunResult {
  executedFiles: string[];
  tableCount: number;
  missingTables: string[];
  foreignKeyCount: number;
  indexCount: number;
  triggerCount: number;
  views: string[];
  seedCounts: {
    roles: number;
    permissions: number;
    rolePermissions: number;
    categories: number;
    locations: number;
  };
}

export async function applyApprovedMigrations(): Promise<MigrationRunResult> {
  const pool = await getPool();
  const client = await pool.connect();

  try {
    const executedFiles: string[] = [];

    for (const file of MIGRATION_FILES) {
      const fullPath = path.resolve(MIGRATIONS_DIR, file);
      if (!fullPath.startsWith(MIGRATIONS_DIR + path.sep)) {
        throw new Error(`Invalid migration path: ${file}`);
      }
      const sql = fs.readFileSync(fullPath, 'utf8');
      await client.query(sql);
      executedFiles.push(file);
    }

    const tablesRes = await client.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name`
    );
    const existingSet = new Set(tablesRes.rows.map((r) => r.table_name));
    const missingTables = REQUIRED_TABLES.filter((t) => !existingSet.has(t));

    const fkRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::TEXT AS count
       FROM information_schema.table_constraints
       WHERE table_schema = 'public' AND constraint_type = 'FOREIGN KEY'`
    );
    const idxRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::TEXT AS count
       FROM pg_indexes
       WHERE schemaname = 'public'`
    );
    const trgRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::TEXT AS count
       FROM information_schema.triggers
       WHERE trigger_schema = 'public'`
    );
    const viewRes = await client.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.views
       WHERE table_schema = 'public'
       ORDER BY table_name`
    );
    const seedRes = await client.query<{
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
    );

    const s = seedRes.rows[0];
    return {
      executedFiles,
      tableCount: tablesRes.rows.length,
      missingTables,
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
  } finally {
    client.release();
  }
}
