import { Router } from 'express';
import { DatabaseUnavailableError, dbQuery, withTransaction } from '../db/pool.ts';
import { type AuthRequest, requireAuth, requirePermission } from '../middleware/auth.ts';
import { recordAuditLog } from '../services/audit.ts';
import {
  ALLOWED_CLAIM_TRANSITIONS,
  type ClaimStatus,
  type VerificationMethod,
  type VerificationStatus,
} from '../types/database.ts';

export const claimsRouter = Router();

const VALID_METHODS = new Set<VerificationMethod>([
  'student_id_check',
  'serial_number_match',
  'unlock_demonstration',
  'secret_detail_qa',
  'purchase_receipt',
  'witness_confirmation',
]);

const VALID_VERIFICATION_STATUSES = new Set<VerificationStatus>(['pending', 'passed', 'failed']);

claimsRouter.get(
  '/claims',
  requireAuth,
  requirePermission('claims:read'),
  async (req: AuthRequest, res) => {
    const canReviewAll = req.user!.permissions.includes('claims:review');

    try {
      const result = await dbQuery(
        `SELECT
           c.id, c.claim_code, c.found_item_id, c.lost_item_id, c.match_id,
           c.claimant_user_id, u.full_name AS claimant_name,
           fi.reference_code AS found_reference_code, fi.title AS found_item_title,
           c.claim_status, c.ownership_statement, c.rejection_reason,
           c.submitted_at, c.reviewed_at, c.updated_at
         FROM claims c
         JOIN users u ON u.id = c.claimant_user_id
         JOIN found_items fi ON fi.id = c.found_item_id
         WHERE ($1::boolean = TRUE OR c.claimant_user_id = $2)
         ORDER BY c.submitted_at DESC
         LIMIT 100`,
        [canReviewAll, req.user!.id]
      );
      res.json({ claims: result.rows });
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      console.error('Failed to load claims:', error);
      res.status(500).json({ error: 'Failed to load claims.' });
    }
  }
);

claimsRouter.post(
  '/claims',
  requireAuth,
  requirePermission('claims:create'),
  async (req: AuthRequest, res) => {
    const { foundItemId, lostItemId, matchId, ownershipStatement } = req.body ?? {};
    if (!Number.isInteger(Number(foundItemId))) {
      res.status(400).json({ error: 'Valid foundItemId is required.' });
      return;
    }
    if (typeof ownershipStatement !== 'string' || ownershipStatement.trim().length < 15) {
      res.status(400).json({
        error: 'Ownership statement must be at least 15 characters with verifiable details.',
      });
      return;
    }

    try {
      const created = await withTransaction(async (client) => {
        const ins = await client.query<{ id: number; claim_code: string }>(
          `INSERT INTO claims (
             found_item_id, lost_item_id, match_id, claimant_user_id, ownership_statement
           ) VALUES ($1, $2, $3, $4, $5)
           RETURNING *`,
          [
            Number(foundItemId),
            lostItemId ? Number(lostItemId) : null,
            matchId ? Number(matchId) : null,
            req.user!.id,
            ownershipStatement.trim(),
          ]
        );

        const claim = ins.rows[0];
        await client.query(
          `UPDATE found_items SET status = 'claim_pending'
           WHERE id = $1 AND status IN ('in_custody', 'matched')`,
          [Number(foundItemId)]
        );

        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'CLAIM_SUBMITTED',
            entityType: 'claims',
            entityId: Number(claim.id),
            newValues: { claim_code: claim.claim_code, found_item_id: Number(foundItemId) },
            req,
          },
          client
        );

        return claim;
      });

      res.status(201).json({ claim: created });
    } catch (error: unknown) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      const pgErr = error as { code?: string; message?: string };
      if (pgErr?.code === '23505') {
        res.status(409).json({ error: 'You already have an active claim for this found item.' });
        return;
      }
      if (pgErr?.code === 'P0001' || pgErr?.code === '23514' || pgErr?.code === '23503') {
        res.status(400).json({ error: pgErr.message || 'Claim submission blocked by policy.' });
        return;
      }
      console.error('Failed to submit claim:', error);
      res.status(500).json({ error: 'Failed to submit claim.' });
    }
  }
);

claimsRouter.patch(
  '/claims/:id/transition',
  requireAuth,
  async (req: AuthRequest, res) => {
    const claimId = Number(req.params.id);
    const { nextStatus, rejectionReason } = req.body ?? {};
    if (!Number.isInteger(claimId) || typeof nextStatus !== 'string') {
      res.status(400).json({ error: 'Valid claim ID and nextStatus are required.' });
      return;
    }

    const targetStatus = nextStatus as ClaimStatus;
    if (!(targetStatus in ALLOWED_CLAIM_TRANSITIONS)) {
      res.status(400).json({ error: `Unknown claim status '${nextStatus}'.` });
      return;
    }

    if (targetStatus === 'completed') {
      res.status(400).json({
        error: 'Claims transition to completed exclusively through POST /api/handovers.',
      });
      return;
    }
    if (
      targetStatus === 'rejected' &&
      (typeof rejectionReason !== 'string' || rejectionReason.trim().length < 5)
    ) {
      res.status(400).json({
        error: 'rejectionReason (at least 5 characters) is required when rejecting a claim.',
      });
      return;
    }

    const isReviewer = req.user!.permissions.includes('claims:review');
    if (targetStatus !== 'withdrawn' && !isReviewer) {
      res.status(403).json({ error: "Forbidden: missing required permission 'claims:review'." });
      return;
    }

    try {
      const updated = await withTransaction(async (client) => {
        const currentRes = await client.query<{
          id: number;
          claim_code: string;
          claim_status: ClaimStatus;
          claimant_user_id: number;
          found_item_id: number;
        }>(
          `SELECT id, claim_code, claim_status, claimant_user_id, found_item_id
           FROM claims WHERE id = $1 FOR UPDATE`,
          [claimId]
        );

        const current = currentRes.rows[0];
        if (!current) {
          return { notFound: true as const };
        }

        if (targetStatus === 'withdrawn' && current.claimant_user_id !== req.user!.id && !isReviewer) {
          return { forbidden: true as const };
        }

        const allowed = ALLOWED_CLAIM_TRANSITIONS[current.claim_status];
        if (!allowed.includes(targetStatus)) {
          return {
            invalidTransition: `Illegal claim_status transition from '${current.claim_status}' to '${targetStatus}'.`,
          };
        }

        const upd = await client.query(
          `UPDATE claims
           SET claim_status = $1::varchar,
               reviewed_by_user_id = CASE WHEN $1::varchar <> 'withdrawn' THEN $2::bigint ELSE reviewed_by_user_id END,
               rejection_reason = CASE WHEN $1::varchar = 'rejected' THEN $3::text ELSE rejection_reason END
           WHERE id = $4::bigint
           RETURNING *`,
          [
            targetStatus,
            req.user!.id,
            typeof rejectionReason === 'string' ? rejectionReason.trim() : null,
            claimId,
          ]
        );

        await client.query(
          `INSERT INTO notifications (user_id, notification_type, title, message, related_entity_type, related_entity_id)
           VALUES ($1, 'claim_status_changed', $2, $3, 'claims', $4)`,
          [
            current.claimant_user_id,
            `Claim ${current.claim_code} updated to ${targetStatus}`,
            `Your claim status changed from ${current.claim_status} to ${targetStatus}.`,
            claimId,
          ]
        );

        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'CLAIM_STATUS_TRANSITION',
            entityType: 'claims',
            entityId: claimId,
            oldValues: { claim_status: current.claim_status },
            newValues: { claim_status: targetStatus, rejection_reason: rejectionReason ?? null },
            req,
          },
          client
        );

        return { claim: upd.rows[0] };
      });

      if ('notFound' in updated) {
        res.status(404).json({ error: 'Claim not found.' });
        return;
      }
      if ('forbidden' in updated) {
        res.status(403).json({ error: 'Only the claimant or desk reviewer can withdraw this claim.' });
        return;
      }
      if ('invalidTransition' in updated) {
        res.status(409).json({ error: updated.invalidTransition });
        return;
      }

      res.json({ claim: updated.claim });
    } catch (error: unknown) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      const pgErr = error as { code?: string; message?: string };
      if (pgErr?.code === '23505' || pgErr?.code === 'P0001' || pgErr?.code === '23514') {
        res.status(409).json({ error: pgErr.message || 'Claim transition constraint error.' });
        return;
      }
      console.error('Failed to transition claim:', error);
      res.status(500).json({ error: 'Failed to transition claim status.' });
    }
  }
);

claimsRouter.post(
  '/claims/:id/verifications',
  requireAuth,
  requirePermission('verifications:create'),
  async (req: AuthRequest, res) => {
    const claimId = Number(req.params.id);
    const { verificationMethod, verificationStatus, evidenceSummary, confidenceScore } = req.body ?? {};

    if (!Number.isInteger(claimId)) {
      res.status(400).json({ error: 'Invalid claim ID.' });
      return;
    }
    if (!VALID_METHODS.has(verificationMethod)) {
      res.status(400).json({ error: 'Invalid verificationMethod.' });
      return;
    }
    if (!VALID_VERIFICATION_STATUSES.has(verificationStatus)) {
      res.status(400).json({ error: 'Invalid verificationStatus.' });
      return;
    }
    if (typeof evidenceSummary !== 'string' || evidenceSummary.trim().length < 5) {
      res.status(400).json({ error: 'evidenceSummary must be at least 5 characters.' });
      return;
    }

    let parsedConfidence: number | null = null;
    if (confidenceScore !== undefined && confidenceScore !== null && confidenceScore !== '') {
      const numericConfidence = Number(confidenceScore);
      if (!Number.isFinite(numericConfidence) || numericConfidence < 0 || numericConfidence > 100) {
        res.status(400).json({ error: 'confidenceScore must be a number between 0 and 100.' });
        return;
      }
      parsedConfidence = Math.round(numericConfidence);
    }

    try {
      const record = await withTransaction(async (client) => {
        const ins = await client.query<{ id: number }>(
          `INSERT INTO verifications (
             claim_id, verifier_user_id, verification_method,
             verification_status, evidence_summary, confidence_score
           ) VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING *`,
          [
            claimId,
            req.user!.id,
            verificationMethod,
            verificationStatus,
            evidenceSummary.trim(),
            parsedConfidence,
          ]
        );

        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'VERIFICATION_RECORDED',
            entityType: 'verifications',
            entityId: Number(ins.rows[0].id),
            newValues: {
              claim_id: claimId,
              verification_method: verificationMethod,
              verification_status: verificationStatus,
              confidence_score: parsedConfidence,
            },
            req,
          },
          client
        );

        return ins.rows[0];
      });

      res.status(201).json({ verification: record });
    } catch (error: unknown) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      const pgErr = error as { code?: string; message?: string };
      if (
        pgErr?.code === 'P0001' ||
        pgErr?.code === '23514' ||
        pgErr?.code === '23503' ||
        pgErr?.code === '22P02'
      ) {
        res.status(400).json({ error: pgErr.message || 'Verification constraint violated.' });
        return;
      }
      console.error('Failed to record verification:', error);
      res.status(500).json({ error: 'Failed to record verification.' });
    }
  }
);
