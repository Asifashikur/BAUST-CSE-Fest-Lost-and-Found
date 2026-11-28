import crypto from 'node:crypto';
import type { Request } from 'express';
import { dbQuery, type PgClientLike } from '../db/pool.ts';

export interface AuditEntryInput {
  actorUserId: number | null;
  actorRoleSnapshot?: string | null;
  action: string;
  entityType: string;
  entityId?: number | null;
  oldValues?: Record<string, unknown> | null;
  newValues?: Record<string, unknown> | null;
  req?: Request;
}

export async function recordAuditLog(
  entry: AuditEntryInput,
  client?: PgClientLike
): Promise<void> {
  const requestId = crypto.randomUUID();
  const forwarded = entry.req?.headers['x-forwarded-for'];
  const rawIp =
    typeof forwarded === 'string'
      ? forwarded.split(',')[0]?.trim()
      : entry.req?.socket?.remoteAddress ?? null;
  const userAgent =
    typeof entry.req?.headers['user-agent'] === 'string'
      ? entry.req.headers['user-agent'].slice(0, 500)
      : null;

  const sql = `INSERT INTO audit_logs (
       actor_user_id,
       actor_role_snapshot,
       action,
       entity_type,
       entity_id,
       old_values,
       new_values,
       ip_address,
       user_agent,
       request_id
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::inet, $9, $10::uuid)`;

  const params = [
    entry.actorUserId,
    entry.actorRoleSnapshot ?? null,
    entry.action,
    entry.entityType,
    entry.entityId ?? null,
    entry.oldValues ? JSON.stringify(entry.oldValues) : null,
    entry.newValues ? JSON.stringify(entry.newValues) : null,
    rawIp || null,
    userAgent,
    requestId,
  ];

  if (client) {
    await client.query(sql, params);
  } else {
    await dbQuery(sql, params);
  }
}
