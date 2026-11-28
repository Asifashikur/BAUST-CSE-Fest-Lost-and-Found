import { Router } from 'express';
import { DatabaseUnavailableError, dbQuery, withTransaction } from '../db/pool.ts';
import { type AuthRequest, requireAuth, requirePermission } from '../middleware/auth.ts';
import { recordAuditLog } from '../services/audit.ts';

export const matchingRouter = Router();

matchingRouter.get(
  '/matches',
  requireAuth,
  requirePermission('matches:read'),
  async (req: AuthRequest, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const isStaffOrVolunteer =
      req.user!.permissions.includes('matches:suggest') ||
      req.user!.permissions.includes('matches:confirm');

    try {
      const result = await dbQuery(
        `SELECT
           m.id, m.lost_item_id, m.found_item_id, m.match_score,
           m.match_method, m.match_status, m.notes, m.created_at, m.updated_at,
           li.reference_code AS lost_reference_code, li.title AS lost_title,
           fi.reference_code AS found_reference_code, fi.title AS found_title,
           li.reporter_user_id
         FROM item_matches m
         JOIN lost_items li ON li.id = m.lost_item_id
         JOIN found_items fi ON fi.id = m.found_item_id
         WHERE ($1::varchar IS NULL OR m.match_status = $1)
           AND ($2::boolean = TRUE OR li.reporter_user_id = $3)
         ORDER BY m.match_score DESC, m.created_at DESC
         LIMIT 100`,
        [status, isStaffOrVolunteer, req.user!.id]
      );
      res.json({ matches: result.rows });
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      console.error('Failed to load matches:', error);
      res.status(500).json({ error: 'Failed to load matches.' });
    }
  }
);

matchingRouter.post(
  '/matches/suggest',
  requireAuth,
  requirePermission('matches:suggest'),
  async (req: AuthRequest, res) => {
    try {
      const result = await withTransaction(async (client) => {
        const candidates = await client.query<{
          lost_item_id: number;
          found_item_id: number;
          computed_score: number;
          reporter_user_id: number;
          lost_ref: string;
          found_ref: string;
        }>(
          `SELECT
             li.id AS lost_item_id,
             fi.id AS found_item_id,
             li.reporter_user_id,
             li.reference_code AS lost_ref,
             fi.reference_code AS found_ref,
             LEAST(
               100.00,
               (
                 CASE WHEN li.category_id = fi.category_id THEN 35 ELSE 0 END +
                 CASE WHEN li.serial_number_hash IS NOT NULL AND li.serial_number_hash = fi.serial_number_hash THEN 45 ELSE 0 END +
                 CASE WHEN li.brand IS NOT NULL AND fi.brand IS NOT NULL AND LOWER(li.brand) = LOWER(fi.brand) THEN 15 ELSE 0 END +
                 CASE WHEN li.color IS NOT NULL AND fi.color IS NOT NULL AND LOWER(li.color) = LOWER(fi.color) THEN 10 ELSE 0 END +
                 CASE WHEN li.last_seen_location_id = fi.found_location_id THEN 10 ELSE 0 END +
                 ROUND((ts_rank(
                   to_tsvector('english', COALESCE(fi.title, '') || ' ' || COALESCE(fi.description, '')),
                   plainto_tsquery('english', li.title)
                 ) * 25)::numeric, 2)
               )
             )::NUMERIC(5,2) AS computed_score
           FROM lost_items li
           JOIN found_items fi ON fi.category_id = li.category_id
           WHERE li.status IN ('open', 'matched')
             AND fi.status IN ('in_custody', 'matched')
             AND fi.found_at >= li.lost_at - INTERVAL '2 hours'
             AND NOT EXISTS (
               SELECT 1 FROM item_matches m
               WHERE m.lost_item_id = li.id AND m.found_item_id = fi.id
             )
           ORDER BY computed_score DESC
           LIMIT 50`
        );

        const createdMatches = [];
        for (const row of candidates.rows) {
          if (Number(row.computed_score) < 40) {
            continue;
          }
          const ins = await client.query(
            `INSERT INTO item_matches (
               lost_item_id, found_item_id, match_score, match_method, match_status, matched_by_user_id
             ) VALUES ($1, $2, $3, 'auto_heuristic', 'suggested', $4)
             ON CONFLICT (lost_item_id, found_item_id) DO NOTHING
             RETURNING *`,
            [row.lost_item_id, row.found_item_id, row.computed_score, req.user!.id]
          );
          if (ins.rows[0]) {
            createdMatches.push(ins.rows[0]);
            await client.query(
              `INSERT INTO notifications (user_id, notification_type, title, message, related_entity_type, related_entity_id)
               VALUES ($1, 'match_found', $2, $3, 'item_matches', $4)`,
              [
                row.reporter_user_id,
                `Potential match found for ${row.lost_ref}`,
                `Found item ${row.found_ref} matched your lost item report with score ${row.computed_score}%.`,
                ins.rows[0].id,
              ]
            );
          }
        }

        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'MATCH_HEURISTIC_RUN',
            entityType: 'item_matches',
            newValues: { created_count: createdMatches.length },
            req,
          },
          client
        );

        return createdMatches;
      });

      res.status(201).json({ createdCount: result.length, matches: result });
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      console.error('Failed to run matching:', error);
      res.status(500).json({ error: 'Failed to generate match suggestions.' });
    }
  }
);

matchingRouter.patch(
  '/matches/:id/status',
  requireAuth,
  requirePermission('matches:confirm'),
  async (req: AuthRequest, res) => {
    const matchId = Number(req.params.id);
    const { matchStatus, notes } = req.body ?? {};
    if (!Number.isInteger(matchId)) {
      res.status(400).json({ error: 'Invalid match ID.' });
      return;
    }
    if (matchStatus !== 'confirmed' && matchStatus !== 'rejected' && matchStatus !== 'expired') {
      res.status(400).json({ error: 'matchStatus must be confirmed, rejected, or expired.' });
      return;
    }

    try {
      const updated = await withTransaction(async (client) => {
        const existingRes = await client.query<{
          id: number;
          lost_item_id: number;
          found_item_id: number;
          match_status: string;
        }>(
          'SELECT id, lost_item_id, found_item_id, match_status FROM item_matches WHERE id = $1 FOR UPDATE',
          [matchId]
        );

        const existing = existingRes.rows[0];
        if (!existing) {
          return null;
        }

        const upd = await client.query(
          `UPDATE item_matches
           SET match_status = $1,
               reviewed_by_user_id = $2,
               notes = COALESCE($3, notes)
           WHERE id = $4
           RETURNING *`,
          [matchStatus, req.user!.id, typeof notes === 'string' ? notes.trim() : null, matchId]
        );

        if (matchStatus === 'confirmed') {
          await client.query(
            `UPDATE lost_items SET status = 'matched' WHERE id = $1 AND status = 'open'`,
            [existing.lost_item_id]
          );
          await client.query(
            `UPDATE found_items SET status = 'matched' WHERE id = $1 AND status = 'in_custody'`,
            [existing.found_item_id]
          );
        }

        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'MATCH_STATUS_UPDATED',
            entityType: 'item_matches',
            entityId: matchId,
            oldValues: { match_status: existing.match_status },
            newValues: { match_status: matchStatus },
            req,
          },
          client
        );

        return upd.rows[0];
      });

      if (!updated) {
        res.status(404).json({ error: 'Match record not found.' });
        return;
      }

      res.json({ match: updated });
    } catch (error: unknown) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      const pgErr = error as { code?: string; message?: string };
      if (pgErr?.code === '23505' || pgErr?.code === 'P0001') {
        res.status(409).json({ error: pgErr.message || 'Match state conflict.' });
        return;
      }
      console.error('Failed to update match status:', error);
      res.status(500).json({ error: 'Failed to update match status.' });
    }
  }
);
