import crypto from 'node:crypto';
import { Router } from 'express';
import { DatabaseUnavailableError, dbQuery, withTransaction } from '../db/pool.ts';
import { type AuthRequest, requireAuth, requirePermission } from '../middleware/auth.ts';
import { recordAuditLog } from '../services/audit.ts';

export const itemsRouter = Router();

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function buildDedupeFingerprint(parts: Array<string | number>): string {
  return sha256Hex(parts.map((p) => String(p).trim().toLowerCase()).join('|'));
}

function handleRouteError(res: { status: (code: number) => { json: (body: unknown) => void } }, error: unknown, fallback: string) {
  if (error instanceof DatabaseUnavailableError) {
    res.status(503).json({
      error: error.message,
      missingEnvVars: error.missingEnvVars,
      driverAvailable: error.driverAvailable,
    });
    return;
  }
  const pgErr = error as { code?: string; message?: string };
  if (pgErr?.code === '23505') {
    res.status(409).json({ error: 'Duplicate active record detected.' });
    return;
  }
  if (pgErr?.code === '23503' || pgErr?.code === '23514') {
    res.status(400).json({ error: pgErr.message || 'Constraint violation on input data.' });
    return;
  }
  console.error(fallback, error);
  res.status(500).json({ error: fallback });
}

itemsRouter.get('/categories', async (_req, res) => {
  try {
    const result = await dbQuery(
      `SELECT id, code, name, parent_category_id, requires_serial_number, is_high_value, retention_days
       FROM item_categories
       ORDER BY (code = 'OTHERS') ASC, name ASC`
    );
    res.json({ categories: result.rows });
  } catch (error) {
    handleRouteError(res, error, 'Failed to load item categories.');
  }
});

itemsRouter.get('/locations', async (_req, res) => {
  try {
    const result = await dbQuery(
      `SELECT id, code, name, building, floor_level, room_or_zone, is_custody_desk
       FROM locations
       WHERE is_active = TRUE
       ORDER BY is_custody_desk DESC, building ASC, name ASC`
    );
    res.json({ locations: result.rows });
  } catch (error) {
    handleRouteError(res, error, 'Failed to load locations.');
  }
});

itemsRouter.get(
  '/lost-items',
  requireAuth,
  requirePermission('lost_items:read'),
  async (req: AuthRequest, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const categoryId = req.query.categoryId ? Number(req.query.categoryId) : null;
    const canManageAll = req.user!.permissions.includes('lost_items:manage');

    try {
      const result = await dbQuery(
        `SELECT
           li.id, li.reference_code, li.reporter_user_id, li.category_id,
           ic.code AS category_code, ic.name AS category_name, li.custom_category,
           li.last_seen_location_id, loc.name AS location_name,
           li.title, li.description, li.brand, li.color, li.distinctive_marks,
           li.lost_at, li.status, li.created_at, li.updated_at,
           u.full_name AS reporter_name
         FROM lost_items li
         JOIN item_categories ic ON ic.id = li.category_id
         JOIN locations loc ON loc.id = li.last_seen_location_id
         JOIN users u ON u.id = li.reporter_user_id
         WHERE ($1::varchar IS NULL OR li.status = $1)
           AND ($2::bigint IS NULL OR li.category_id = $2)
           AND ($3::boolean = TRUE OR li.reporter_user_id = $4)
         ORDER BY li.created_at DESC
         LIMIT 100`,
        [status, Number.isFinite(categoryId) ? categoryId : null, canManageAll, req.user!.id]
      );
      res.json({ items: result.rows });
    } catch (error) {
      handleRouteError(res, error, 'Failed to fetch lost items.');
    }
  }
);

itemsRouter.post(
  '/lost-items',
  requireAuth,
  requirePermission('lost_items:create'),
  async (req: AuthRequest, res) => {
    const {
      categoryId,
      customCategory,
      lastSeenLocationId,
      title,
      description,
      brand,
      color,
      serialNumber,
      distinctiveMarks,
      lostAt,
    } = req.body ?? {};

    if (!Number.isInteger(Number(categoryId)) || !Number.isInteger(Number(lastSeenLocationId))) {
      res.status(400).json({ error: 'Valid categoryId and lastSeenLocationId are required.' });
      return;
    }
    if (typeof title !== 'string' || title.trim().length < 3) {
      res.status(400).json({ error: 'Title must be at least 3 characters.' });
      return;
    }
    if (typeof description !== 'string' || description.trim().length < 10) {
      res.status(400).json({ error: 'Description must be at least 10 characters.' });
      return;
    }

    const lostDate = lostAt ? new Date(lostAt) : new Date();
    if (Number.isNaN(lostDate.getTime())) {
      res.status(400).json({ error: 'Invalid lostAt timestamp.' });
      return;
    }

    try {
      const catRes = await dbQuery<{ id: number; code: string; name: string }>(
        `SELECT id, code, name FROM item_categories WHERE id = $1`,
        [Number(categoryId)]
      );
      const selectedCategory = catRes.rows[0];
      if (!selectedCategory) {
        res.status(400).json({ error: 'Selected categoryId does not exist.' });
        return;
      }

      let resolvedCustomCategory: string | null = null;
      if (selectedCategory.code === 'OTHERS') {
        if (typeof customCategory !== 'string' || customCategory.trim().length < 2) {
          res.status(400).json({
            error: 'Please specify the item category (at least 2 characters) when selecting Others.',
          });
          return;
        }
        resolvedCustomCategory = customCategory.trim().slice(0, 100);
      }

      const dedupeFingerprint = buildDedupeFingerprint([
        req.user!.id,
        Number(categoryId),
        resolvedCustomCategory || '',
        title,
        lostDate.toISOString().slice(0, 10),
      ]);
      const serialHash =
        typeof serialNumber === 'string' && serialNumber.trim().length > 0
          ? sha256Hex(serialNumber.trim().toUpperCase())
          : null;

      const inserted = await withTransaction(async (client) => {
        const result = await client.query<{ id: number; reference_code: string }>(
          `INSERT INTO lost_items (
             reporter_user_id, category_id, custom_category, last_seen_location_id,
             title, description, brand, color, serial_number_hash,
             distinctive_marks, lost_at, dedupe_fingerprint
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING *`,
          [
            req.user!.id,
            Number(categoryId),
            resolvedCustomCategory,
            Number(lastSeenLocationId),
            title.trim(),
            description.trim(),
            typeof brand === 'string' && brand.trim() ? brand.trim() : null,
            typeof color === 'string' && color.trim() ? color.trim() : null,
            serialHash,
            typeof distinctiveMarks === 'string' && distinctiveMarks.trim()
              ? distinctiveMarks.trim()
              : null,
            lostDate.toISOString(),
            dedupeFingerprint,
          ]
        );

        const row = result.rows[0];
        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'LOST_ITEM_CREATED',
            entityType: 'lost_items',
            entityId: Number(row.id),
            newValues: {
              reference_code: row.reference_code,
              title: title.trim(),
              custom_category: resolvedCustomCategory,
            },
            req,
          },
          client
        );
        return row;
      });

      res.status(201).json({ item: inserted });
    } catch (error) {
      handleRouteError(res, error, 'Failed to create lost item report.');
    }
  }
);

itemsRouter.get(
  '/found-items',
  requireAuth,
  requirePermission('found_items:read'),
  async (req: AuthRequest, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const categoryId = req.query.categoryId ? Number(req.query.categoryId) : null;
    const canInspectHidden = req.user!.permissions.includes('found_items:inspect');

    try {
      const result = await dbQuery(
        `SELECT
           fi.id, fi.reference_code, fi.category_id, ic.code AS category_code,
           ic.name AS category_name, fi.custom_category,
           fi.found_location_id, fl.name AS found_location_name,
           fi.custody_location_id, cl.name AS custody_location_name,
           fi.title, fi.description, fi.brand, fi.color,
           CASE WHEN $3::boolean THEN fi.hidden_identifying_detail ELSE NULL END AS hidden_identifying_detail,
           fi.found_at, fi.status, fi.created_at, fi.updated_at
         FROM found_items fi
         JOIN item_categories ic ON ic.id = fi.category_id
         JOIN locations fl ON fl.id = fi.found_location_id
         JOIN locations cl ON cl.id = fi.custody_location_id
         WHERE ($1::varchar IS NULL OR fi.status = $1)
           AND ($2::bigint IS NULL OR fi.category_id = $2)
         ORDER BY fi.created_at DESC
         LIMIT 100`,
        [status, Number.isFinite(categoryId) ? categoryId : null, canInspectHidden]
      );
      res.json({ items: result.rows });
    } catch (error) {
      handleRouteError(res, error, 'Failed to fetch found items.');
    }
  }
);

itemsRouter.post(
  '/found-items',
  requireAuth,
  requirePermission('found_items:create'),
  async (req: AuthRequest, res) => {
    const {
      finderUserId,
      categoryId,
      customCategory,
      foundLocationId,
      custodyLocationId,
      title,
      description,
      brand,
      color,
      serialNumber,
      hiddenIdentifyingDetail,
      foundAt,
    } = req.body ?? {};

    if (
      !Number.isInteger(Number(categoryId)) ||
      !Number.isInteger(Number(foundLocationId)) ||
      !Number.isInteger(Number(custodyLocationId))
    ) {
      res.status(400).json({
        error: 'Valid categoryId, foundLocationId, and custodyLocationId are required.',
      });
      return;
    }
    if (typeof title !== 'string' || title.trim().length < 3) {
      res.status(400).json({ error: 'Title must be at least 3 characters.' });
      return;
    }
    if (typeof description !== 'string' || description.trim().length < 10) {
      res.status(400).json({ error: 'Description must be at least 10 characters.' });
      return;
    }

    const foundDate = foundAt ? new Date(foundAt) : new Date();
    if (Number.isNaN(foundDate.getTime())) {
      res.status(400).json({ error: 'Invalid foundAt timestamp.' });
      return;
    }

    try {
      const catRes = await dbQuery<{ id: number; code: string; name: string }>(
        `SELECT id, code, name FROM item_categories WHERE id = $1`,
        [Number(categoryId)]
      );
      const selectedCategory = catRes.rows[0];
      if (!selectedCategory) {
        res.status(400).json({ error: 'Selected categoryId does not exist.' });
        return;
      }

      let resolvedCustomCategory: string | null = null;
      if (selectedCategory.code === 'OTHERS') {
        if (typeof customCategory !== 'string' || customCategory.trim().length < 2) {
          res.status(400).json({
            error: 'Please specify the item category (at least 2 characters) when selecting Others.',
          });
          return;
        }
        resolvedCustomCategory = customCategory.trim().slice(0, 100);
      }

      const dedupeFingerprint = buildDedupeFingerprint([
        Number(custodyLocationId),
        Number(categoryId),
        resolvedCustomCategory || '',
        title,
        brand || '',
        color || '',
        foundDate.toISOString().slice(0, 10),
      ]);
      const serialHash =
        typeof serialNumber === 'string' && serialNumber.trim().length > 0
          ? sha256Hex(serialNumber.trim().toUpperCase())
          : null;

      const inserted = await withTransaction(async (client) => {
        const result = await client.query<{ id: number; reference_code: string }>(
          `INSERT INTO found_items (
             finder_user_id, logged_by_user_id, category_id, custom_category,
             found_location_id, custody_location_id, title, description,
             brand, color, serial_number_hash, hidden_identifying_detail,
             found_at, dedupe_fingerprint
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           RETURNING id, reference_code, category_id, custom_category, found_location_id, custody_location_id,
                     title, description, brand, color, found_at, status, created_at`,
          [
            finderUserId ? Number(finderUserId) : null,
            req.user!.id,
            Number(categoryId),
            resolvedCustomCategory,
            Number(foundLocationId),
            Number(custodyLocationId),
            title.trim(),
            description.trim(),
            typeof brand === 'string' && brand.trim() ? brand.trim() : null,
            typeof color === 'string' && color.trim() ? color.trim() : null,
            serialHash,
            typeof hiddenIdentifyingDetail === 'string' && hiddenIdentifyingDetail.trim()
              ? hiddenIdentifyingDetail.trim()
              : null,
            foundDate.toISOString(),
            dedupeFingerprint,
          ]
        );

        const row = result.rows[0];
        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'FOUND_ITEM_LOGGED',
            entityType: 'found_items',
            entityId: Number(row.id),
            newValues: {
              reference_code: row.reference_code,
              title: title.trim(),
              custom_category: resolvedCustomCategory,
            },
            req,
          },
          client
        );
        return row;
      });

      res.status(201).json({ item: inserted });
    } catch (error) {
      handleRouteError(res, error, 'Failed to log found item.');
    }
  }
);
