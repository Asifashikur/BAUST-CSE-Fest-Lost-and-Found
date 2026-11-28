import { Router, type Request, type Response } from 'express';
import { DatabaseUnavailableError, dbQuery, withTransaction } from '../db/pool.ts';
import {
  type AuthRequest,
  extractSessionCookie,
  hashPassword,
  loadAuthenticatedUser,
  requireAuth,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from '../middleware/auth.ts';
import { recordAuditLog } from '../services/audit.ts';

export const authRouter = Router();

function setSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.cookie('baust_session', token, {
    httpOnly: true,
    sameSite: isHttps ? 'none' : 'lax',
    secure: isHttps,
    path: '/',
    maxAge: 1000 * 60 * 60 * 12,
  });
}

function clearSessionCookie(req: Request, res: Response): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.clearCookie('baust_session', {
    httpOnly: true,
    sameSite: isHttps ? 'none' : 'lax',
    secure: isHttps,
    path: '/',
  });
}

authRouter.post('/register', async (req, res) => {
  const {
    email,
    password,
    fullName,
    phone,
    studentOrRegNo,
    institution,
    department,
    batchOrYear,
    teamName,
  } = req.body ?? {};

  if (typeof email !== 'string' || !email.includes('@')) {
    res.status(400).json({ error: 'A valid email address is required.' });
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
  if (typeof studentOrRegNo !== 'string' || studentOrRegNo.trim().length < 3) {
    res.status(400).json({ error: 'Student or registration number is required.' });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();

  try {
    const passwordHash = await hashPassword(password);

    const created = await withTransaction(async (client) => {
      const userInsert = await client.query<{
        id: number;
        public_id: string;
        email: string;
        full_name: string;
      }>(
        `INSERT INTO users (email, password_hash, full_name, phone, user_type)
         VALUES ($1, $2, $3, $4, 'participant')
         RETURNING id, public_id, email, full_name`,
        [normalizedEmail, passwordHash, fullName.trim(), phone ? String(phone).trim() : null]
      );

      const user = userInsert.rows[0];

      await client.query(
        `INSERT INTO participants (
           user_id, user_type, student_or_reg_no, institution, department, batch_or_year, team_name
         ) VALUES ($1, 'participant', $2, $3, $4, $5, $6)`,
        [
          user.id,
          studentOrRegNo.trim(),
          typeof institution === 'string' && institution.trim() ? institution.trim() : 'BAUST',
          typeof department === 'string' && department.trim() ? department.trim() : null,
          typeof batchOrYear === 'string' && batchOrYear.trim() ? batchOrYear.trim() : null,
          typeof teamName === 'string' && teamName.trim() ? teamName.trim() : null,
        ]
      );

      await client.query(
        `INSERT INTO user_roles (user_id, role_id)
         SELECT $1, id FROM roles WHERE code = 'participant'`,
        [user.id]
      );

      await recordAuditLog(
        {
          actorUserId: Number(user.id),
          actorRoleSnapshot: 'participant',
          action: 'USER_REGISTERED',
          entityType: 'users',
          entityId: Number(user.id),
          newValues: { email: normalizedEmail, user_type: 'participant' },
          req,
        },
        client
      );

      return user;
    });

    const profile = await loadAuthenticatedUser(Number(created.id));
    const token = signSessionToken(Number(created.id), created.public_id);
    setSessionCookie(req, res, token);
    res.status(201).json({ token, user: profile });
  } catch (error: unknown) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    const pgCode = (error as { code?: string })?.code;
    if (pgCode === '23505') {
      res.status(409).json({ error: 'An account with this email or registration number already exists.' });
      return;
    }
    console.error('Register failed:', error);
    res.status(500).json({ error: 'Registration failed.' });
  }
});

authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    res.status(400).json({ error: 'Email and password are required.' });
    return;
  }

  try {
    const result = await dbQuery<{
      id: number;
      public_id: string;
      password_hash: string;
      account_status: string;
    }>(
      `SELECT id, public_id, password_hash, account_status
       FROM users
       WHERE email = $1`,
      [email.trim().toLowerCase()]
    );

    const userRow = result.rows[0];
    if (!userRow) {
      res.status(401).json({ error: 'Invalid credentials.' });
      return;
    }
    if (userRow.account_status !== 'active') {
      res.status(403).json({ error: 'Account is not active.' });
      return;
    }

    const valid = await verifyPassword(password, userRow.password_hash);
    if (!valid) {
      res.status(401).json({ error: 'Invalid credentials.' });
      return;
    }

    await dbQuery('UPDATE users SET last_login_at = NOW() WHERE id = $1', [userRow.id]);
    const profile = await loadAuthenticatedUser(Number(userRow.id));
    const token = signSessionToken(Number(userRow.id), userRow.public_id);
    setSessionCookie(req, res, token);

    res.json({ token, user: profile });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    console.error('Login failed:', error);
    res.status(500).json({ error: 'Authentication failed.' });
  }
});

authRouter.post('/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ loggedOut: true });
});

authRouter.get('/session', async (req, res) => {
  const header = req.headers.authorization;
  const bearerToken =
    header && header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : null;
  const token = bearerToken || extractSessionCookie(req.headers.cookie);
  if (!token) {
    res.json({ authenticated: false, user: null });
    return;
  }
  const payload = verifySessionToken(token);
  if (!payload) {
    res.json({ authenticated: false, user: null });
    return;
  }
  try {
    const user = await loadAuthenticatedUser(payload.sub);
    res.json({ authenticated: Boolean(user), user: user ?? null });
  } catch {
    res.json({ authenticated: false, user: null });
  }
});

authRouter.get('/me', requireAuth, (req: AuthRequest, res) => {
  res.json({ user: req.user });
});

authRouter.get('/bootstrap-status', async (_req, res) => {
  try {
    const result = await dbQuery<{ count: string }>(
      `SELECT COUNT(*)::TEXT AS count
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
       WHERE r.code = 'super_admin' AND ur.is_active = TRUE`
    );
    res.json({ hasSuperAdmin: Number(result.rows[0]?.count ?? '0') > 0 });
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    console.error('Bootstrap status check failed:', error);
    res.status(500).json({ error: 'Failed to check bootstrap status.' });
  }
});

authRouter.post('/bootstrap-admin', async (req, res) => {
  const { email, password, fullName, phone, employeeCode, designation } = req.body ?? {};

  if (typeof email !== 'string' || !email.includes('@')) {
    res.status(400).json({ error: 'A valid email address is required.' });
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

  const normalizedEmail = email.trim().toLowerCase();
  const empCode =
    typeof employeeCode === 'string' && employeeCode.trim().length >= 2
      ? employeeCode.trim()
      : `STAFF-${Date.now()}`;
  const staffDesignation =
    typeof designation === 'string' && designation.trim().length >= 2
      ? designation.trim()
      : 'CSE Fest Lost & Found Coordinator';

  try {
    const passwordHash = await hashPassword(password);

    const created = await withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(9042026)');

      const existingAdmin = await client.query<{ count: string }>(
        `SELECT COUNT(*)::TEXT AS count
         FROM user_roles ur
         JOIN roles r ON r.id = ur.role_id
         WHERE r.code = 'super_admin' AND ur.is_active = TRUE`
      );
      if (Number(existingAdmin.rows[0]?.count ?? '0') > 0) {
        throw Object.assign(
          new Error('Super administrator has already been initialized.'),
          { httpStatus: 409 }
        );
      }

      const userInsert = await client.query<{ id: number; public_id: string }>(
        `INSERT INTO users (email, password_hash, full_name, phone, user_type, email_verified)
         VALUES ($1, $2, $3, $4, 'staff', TRUE)
         RETURNING id, public_id`,
        [normalizedEmail, passwordHash, fullName.trim(), phone ? String(phone).trim() : null]
      );
      const user = userInsert.rows[0];

      await client.query(
        `INSERT INTO staff (user_id, user_type, employee_code, designation, department, can_approve_handover)
         VALUES ($1, 'staff', $2, $3, 'CSE', TRUE)`,
        [user.id, empCode, staffDesignation]
      );

      await client.query(
        `INSERT INTO user_roles (user_id, role_id, assigned_by)
         SELECT $1, id, $1 FROM roles WHERE code IN ('super_admin', 'desk_officer')`,
        [user.id]
      );

      await recordAuditLog(
        {
          actorUserId: Number(user.id),
          actorRoleSnapshot: 'super_admin,desk_officer',
          action: 'SUPER_ADMIN_BOOTSTRAPPED',
          entityType: 'users',
          entityId: Number(user.id),
          newValues: { email: normalizedEmail, employee_code: empCode },
          req,
        },
        client
      );

      return user;
    });

    const profile = await loadAuthenticatedUser(Number(created.id));
    const token = signSessionToken(Number(created.id), created.public_id);
    setSessionCookie(req, res, token);
    res.status(201).json({ token, user: profile });
  } catch (error: unknown) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({ error: error.message, missingEnvVars: error.missingEnvVars });
      return;
    }
    const typed = error as { httpStatus?: number; code?: string };
    if (typed.httpStatus) {
      res.status(typed.httpStatus).json({ error: (error as Error).message });
      return;
    }
    if (typed.code === '23505') {
      res.status(409).json({ error: 'Email or employee code already exists.' });
      return;
    }
    console.error('Bootstrap admin failed:', error);
    res.status(500).json({ error: 'Failed to bootstrap administrator.' });
  }
});
