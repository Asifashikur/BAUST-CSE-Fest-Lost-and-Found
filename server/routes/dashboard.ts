import { Router } from 'express';
import { DatabaseUnavailableError, dbQuery, withTransaction } from '../db/pool.ts';
import { type AuthRequest, requireAuth, requirePermission } from '../middleware/auth.ts';
import { recordAuditLog } from '../services/audit.ts';

export const dashboardRouter = Router();

dashboardRouter.get(
  '/dashboard/stats',
  requireAuth,
  requirePermission('dashboard:read'),
  async (_req: AuthRequest, res) => {
    try {
      const [summaryRes, byCategoryRes, byLocationRes] = await Promise.all([
        dbQuery('SELECT * FROM v_dashboard_stats'),
        dbQuery(
          `SELECT
             ic.code, ic.name,
             COUNT(DISTINCT li.id)::INT AS lost_count,
             COUNT(DISTINCT fi.id)::INT AS found_count
           FROM item_categories ic
           LEFT JOIN lost_items li ON li.category_id = ic.id
           LEFT JOIN found_items fi ON fi.category_id = ic.id
           GROUP BY ic.id, ic.code, ic.name
           ORDER BY ic.name ASC`
        ),
        dbQuery(
          `SELECT
             loc.code, loc.name, loc.is_custody_desk,
             COUNT(DISTINCT li.id)::INT AS lost_reports,
             COUNT(DISTINCT fi.id)::INT AS custody_items
           FROM locations loc
           LEFT JOIN lost_items li ON li.last_seen_location_id = loc.id
           LEFT JOIN found_items fi ON fi.custody_location_id = loc.id AND fi.status = 'in_custody'
           WHERE loc.is_active = TRUE
           GROUP BY loc.id, loc.code, loc.name, loc.is_custody_desk
           ORDER BY custody_items DESC, loc.name ASC`
        ),
      ]);

      res.json({
        summary: summaryRes.rows[0] ?? null,
        byCategory: byCategoryRes.rows,
        byLocation: byLocationRes.rows,
      });
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      console.error('Failed to fetch dashboard stats:', error);
      res.status(500).json({ error: 'Failed to fetch dashboard statistics.' });
    }
  }
);

dashboardRouter.get('/notifications', requireAuth, async (req: AuthRequest, res) => {
  try {
    const result = await dbQuery(
      `SELECT id, notification_type, title, message, related_entity_type, related_entity_id, is_read, read_at, created_at
       FROM notifications
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [req.user!.id]
    );
    res.json({ notifications: result.rows });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    console.error('Failed to load notifications:', error);
    res.status(500).json({ error: 'Failed to load notifications.' });
  }
});

dashboardRouter.patch('/notifications/:id/read', requireAuth, async (req: AuthRequest, res) => {
  const notifId = Number(req.params.id);
  if (!Number.isInteger(notifId)) {
    res.status(400).json({ error: 'Invalid notification ID.' });
    return;
  }

  try {
    const result = await dbQuery(
      `UPDATE notifications
       SET is_read = TRUE, read_at = COALESCE(read_at, NOW())
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [notifId, req.user!.id]
    );
    if (!result.rows[0]) {
      res.status(404).json({ error: 'Notification not found.' });
      return;
    }
    res.json({ notification: result.rows[0] });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    console.error('Failed to mark notification read:', error);
    res.status(500).json({ error: 'Failed to update notification.' });
  }
});

dashboardRouter.get(
  '/audit-logs',
  requireAuth,
  requirePermission('audit_logs:read'),
  async (_req: AuthRequest, res) => {
    try {
      const result = await dbQuery(
        `SELECT
           al.id, al.actor_user_id, u.email AS actor_email, al.actor_role_snapshot,
           al.action, al.entity_type, al.entity_id, al.old_values, al.new_values,
           al.ip_address, al.request_id, al.created_at
         FROM audit_logs al
         LEFT JOIN users u ON u.id = al.actor_user_id
         ORDER BY al.created_at DESC
         LIMIT 100`
      );
      res.json({ auditLogs: result.rows });
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      console.error('Failed to load audit logs:', error);
      res.status(500).json({ error: 'Failed to load audit logs.' });
    }
  }
);

dashboardRouter.get(
  '/admin/roles',
  requireAuth,
  requirePermission('rbac:manage'),
  async (_req: AuthRequest, res) => {
    try {
      const result = await dbQuery(
        `SELECT r.id, r.code, r.name, r.description, r.is_system,
                ARRAY_AGG(p.code ORDER BY p.code) AS permissions
         FROM roles r
         LEFT JOIN role_permissions rp ON rp.role_id = r.id
         LEFT JOIN permissions p ON p.id = rp.permission_id
         GROUP BY r.id
         ORDER BY r.id ASC`
      );
      res.json({ roles: result.rows });
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      console.error('Failed to load roles:', error);
      res.status(500).json({ error: 'Failed to load RBAC roles.' });
    }
  }
);

dashboardRouter.post(
  '/admin/user-roles',
  requireAuth,
  requirePermission('rbac:manage'),
  async (req: AuthRequest, res) => {
    const { userId, roleCode, expiresAt } = req.body ?? {};
    if (!Number.isInteger(Number(userId)) || typeof roleCode !== 'string') {
      res.status(400).json({ error: 'Valid userId and roleCode are required.' });
      return;
    }

    try {
      const assigned = await withTransaction(async (client) => {
        const roleRes = await client.query<{ id: number }>(
          'SELECT id FROM roles WHERE code = $1',
          [roleCode.trim()]
        );
        const role = roleRes.rows[0];
        if (!role) {
          return null;
        }

        const upsert = await client.query(
          `INSERT INTO user_roles (user_id, role_id, assigned_by, expires_at, is_active)
           VALUES ($1, $2, $3, $4, TRUE)
           ON CONFLICT (user_id, role_id) DO UPDATE
             SET is_active = TRUE,
                 assigned_by = EXCLUDED.assigned_by,
                 assigned_at = NOW(),
                 expires_at = EXCLUDED.expires_at
           RETURNING *`,
          [Number(userId), role.id, req.user!.id, expiresAt ? new Date(expiresAt).toISOString() : null]
        );

        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'ROLE_ASSIGNED',
            entityType: 'user_roles',
            entityId: Number(upsert.rows[0].id),
            newValues: { target_user_id: Number(userId), role_code: roleCode.trim() },
            req,
          },
          client
        );

        return upsert.rows[0];
      });

      if (!assigned) {
        res.status(404).json({ error: `Role '${roleCode}' not found.` });
        return;
      }

      res.status(201).json({ userRole: assigned });
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      console.error('Failed to assign role:', error);
      res.status(500).json({ error: 'Failed to assign user role.' });
    }
  }
);

dashboardRouter.post(
  '/admin/staff',
  requireAuth,
  requirePermission('rbac:manage'),
  async (req: AuthRequest, res) => {
    const { email, password, fullName, userType, code, designation } = req.body ?? {};
    if (typeof email !== 'string' || !email.includes('@')) {
      res.status(400).json({ error: 'A valid email is required.' });
      return;
    }
    if (typeof password !== 'string' || password.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters.' });
      return;
    }
    if (typeof fullName !== 'string' || fullName.trim().length < 2) {
      res.status(400).json({ error: 'Full name is required.' });
      return;
    }
    if (userType !== 'staff' && userType !== 'volunteer') {
      res.status(400).json({ error: "userType must be 'staff' or 'volunteer'." });
      return;
    }

    const { hashPassword } = await import('../middleware/auth.ts');
    const passwordHash = await hashPassword(password);
    const normalizedEmail = email.trim().toLowerCase();
    const badgeOrEmpCode =
      typeof code === 'string' && code.trim().length >= 2
        ? code.trim()
        : `${userType.toUpperCase()}-${Date.now()}`;

    try {
      const created = await withTransaction(async (client) => {
        const userIns = await client.query<{ id: number; public_id: string; email: string }>(
          `INSERT INTO users (email, password_hash, full_name, user_type, email_verified)
           VALUES ($1, $2, $3, $4, TRUE)
           RETURNING id, public_id, email`,
          [normalizedEmail, passwordHash, fullName.trim(), userType]
        );
        const u = userIns.rows[0];

        if (userType === 'staff') {
          await client.query(
            `INSERT INTO staff (user_id, user_type, employee_code, designation, department, can_approve_handover)
             VALUES ($1, 'staff', $2, $3, 'CSE', TRUE)`,
            [u.id, badgeOrEmpCode, typeof designation === 'string' && designation.trim() ? designation.trim() : 'Desk Officer']
          );
          await client.query(
            `INSERT INTO user_roles (user_id, role_id, assigned_by)
             SELECT $1, id, $2 FROM roles WHERE code = 'desk_officer'`,
            [u.id, req.user!.id]
          );
        } else {
          await client.query(
            `INSERT INTO volunteers (user_id, user_type, volunteer_badge_no, department, is_on_duty)
             VALUES ($1, 'volunteer', $2, 'CSE', TRUE)`,
            [u.id, badgeOrEmpCode]
          );
          await client.query(
            `INSERT INTO user_roles (user_id, role_id, assigned_by)
             SELECT $1, id, $2 FROM roles WHERE code = 'volunteer'`,
            [u.id, req.user!.id]
          );
        }

        await recordAuditLog(
          {
            actorUserId: req.user!.id,
            actorRoleSnapshot: req.user!.roles.join(','),
            action: 'STAFF_OR_VOLUNTEER_CREATED',
            entityType: 'users',
            entityId: Number(u.id),
            newValues: { email: normalizedEmail, user_type: userType, code: badgeOrEmpCode },
            req,
          },
          client
        );

        return u;
      });

      res.status(201).json({ user: created });
    } catch (error: unknown) {
      if (error instanceof DatabaseUnavailableError) {
        res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
        return;
      }
      const pgErr = error as { code?: string };
      if (pgErr?.code === '23505') {
        res.status(409).json({ error: 'Email or staff/volunteer code already exists.' });
        return;
      }
      console.error('Failed to provision staff/volunteer:', error);
      res.status(500).json({ error: 'Failed to create staff/volunteer user.' });
    }
  }
);
