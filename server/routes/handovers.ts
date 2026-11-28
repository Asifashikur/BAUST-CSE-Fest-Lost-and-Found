import { Router } from 'express';
import { DatabaseUnavailableError, dbQuery, withTransaction } from '../db/pool.ts';
import { type AuthRequest, requireAuth, requirePermission } from '../middleware/auth.ts';
import { recordAuditLog } from '../services/audit.ts';
import type { RecipientDocumentType } from '../types/database.ts';

export const handoversRouter = Router();

const VALID_DOC_TYPES = new Set<RecipientDocumentType>([
  'student_id',
  'national_id',
  'fest_pass',
  'staff_id',
]);

handoversRouter.get(
  '/handovers',
  requireAuth,
  requirePermission('claims:read'),
  async (req: AuthRequest, res) => {
    const canViewAll = req.user!.permissions.includes('handovers:execute');
    try {
      const result = await dbQuery(
        `SELECT
           h.id, h.handover_code, h.claim_id, h.found_item_id,
           h.recipient_user_id, ru.full_name AS recipient_name,
           h.handed_over_by_user_id, ou.full_name AS officer_name,
           h.handover_location_id, loc.name AS location_name,
           h.recipient_id_document_type, h.recipient_id_last4,
           h.handover_otp_verified, h.handed_over_at
         FROM handovers h
         JOIN users ru ON ru.id = h.recipient_user_id
         JOIN users ou ON ou.id = h.handed_over_by_user_id
         JOIN locations loc ON loc.id = h.handover_location_id
         WHERE ($1::boolean = TRUE OR h.recipient_user_id = $2)
         ORDER BY h.handed_over_at DESC
         LIMIT 100`,
        [canViewAll, req.user!.id]
      );
      res.json({ handovers: result.rows });
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      console.error('Failed to fetch handovers:', error);
      res.status(500).json({ error: 'Failed to fetch handovers.' });
    }
  }
);

handoversRouter.post(
  '/handovers',
  requireAuth,
  requirePermission('handovers:execute'),
  async (req: AuthRequest, res) => {
    const {
      claimId,
      handoverLocationId,
      recipientIdDocumentType,
      recipientIdLast4,
      handoverOtpVerified,
      notes,
    } = req.body ?? {};

    if (!Number.isInteger(Number(claimId)) || !Number.isInteger(Number(handoverLocationId))) {
      res.status(400).json({ error: 'Valid claimId and handoverLocationId are required.' });
      return;
    }
    if (!VALID_DOC_TYPES.has(recipientIdDocumentType)) {
      res.status(400).json({ error: 'Invalid recipientIdDocumentType.' });
      return;
    }
    if (typeof recipientIdLast4 !== 'string' || recipientIdLast4.trim().length < 2) {
      res.status(400).json({ error: 'recipientIdLast4 (min 2 chars) is required.' });
      return;
    }

    try {
      const handover = await withTransaction(async (client) => {
        const claimRes = await client.query<{
          id: number;
          found_item_id: number;
          lost_item_id: number | null;
          claimant_user_id: number;
          claim_status: string;
        }>(
          `SELECT id, found_item_id, lost_item_id, claimant_user_id, claim_status
           FROM claims
           WHERE id = $1
           FOR UPDATE`,
          [Number(claimId)]
        );

        const claim = claimRes.rows[0];
        if (!claim) {
          throw Object.assign(new Error('Claim not found.'), { httpStatus: 404 });
        }
        if (claim.claim_status !== 'approved') {
          throw Object.assign(
            new Error(`Handover requires claim to be in 'approved' status (current: ${claim.claim_status}).`),
            { httpStatus: 409 }
          );
        }

        // Trigger fn_execute_handover_integrity locks found_items, checks verifications,
        // updates claims -> 'completed', found_items -> 'handed_over', lost_items -> 'recovered'.
        const ins = await client.query<{ id: number; handover_code: string }>(
          `INSERT INTO handovers (
             claim_id, found_item_id, recipient_user_id, handed_over_by_user_id,
             handover_location_id, recipient_id_document_type, recipient_id_last4,
             handover_otp_verified, notes
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING *`,
          [
            claim.id,
            claim.found_item_id,
            claim.claimant_user_id,
            req.user!.id,
            Number(handoverLocationId),
            recipientIdDocumentType,
            recipientIdLast4.trim(),
            Boolean(handoverOtpVerified),
            typeof notes === 'string' && notes.trim() ? notes.trim() : null,
          ]
        );

        const created = ins.rows[0];

        await client.query(
          `INSERT INTO notifications (user_id, notification_type, title, message, related_entity_type, related_entity_id)
           VALUES ($1, 'handover_completed', $2, $3, 'handovers', $4)`,
          [
            claim.claimant_user_id,
            `Handover Completed (${created.handover_code})`,
            `Your item handover has been recorded and completed.`,
            created.id,
          ]
        );

        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'HANDOVER_EXECUTED',
            entityType: 'handovers',
            entityId: Number(created.id),
            newValues: {
              handover_code: created.handover_code,
              claim_id: claim.id,
              found_item_id: claim.found_item_id,
              recipient_user_id: claim.claimant_user_id,
            },
            req,
          },
          client
        );

        return created;
      });

      res.status(201).json({ handover });
    } catch (error: unknown) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      const typed = error as { httpStatus?: number; code?: string; message?: string };
      if (typed.httpStatus) {
        res.status(typed.httpStatus).json({ error: typed.message });
        return;
      }
      if (typed.code === '23505' || typed.code === 'P0001') {
        res.status(409).json({ error: typed.message || 'Handover conflict or precondition failed.' });
        return;
      }
      if (typed.code === '23503' || typed.code === '23514') {
        res.status(400).json({ error: typed.message || 'Invalid handover reference or document details.' });
        return;
      }
      console.error('Handover transaction failed:', error);
      res.status(500).json({ error: 'Handover transaction failed.' });
    }
  }
);
