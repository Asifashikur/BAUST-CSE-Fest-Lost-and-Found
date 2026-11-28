import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getSessionSecret } from '../config/env.ts';
import { DatabaseUnavailableError, dbQuery } from '../db/pool.ts';
import type { AuthenticatedUser, UserType } from '../types/database.ts';

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
}

interface TokenPayload {
  sub: number;
  pub: string;
  exp: number;
}

export function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(`scrypt$${salt}$${derivedKey.toString('hex')}`);
    });
  });
}

export function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const parts = storedHash.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
      resolve(false);
      return;
    }
    const [, salt, hexHash] = parts;
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      const expected = Buffer.from(hexHash, 'hex');
      if (expected.length !== derivedKey.length) {
        resolve(false);
        return;
      }
      resolve(crypto.timingSafeEqual(expected, derivedKey));
    });
  });
}

export function signSessionToken(userId: number, publicId: string): string {
  const payload: TokenPayload = {
    sub: userId,
    pub: publicId,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 12,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
}

export function verifySessionToken(token: string): TokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) {
    return null;
  }
  const [encodedPayload, providedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encodedPayload)
    .digest('base64url');

  const a = Buffer.from(providedSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8')
    ) as TokenPayload;
    if (!parsed.sub || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function loadAuthenticatedUser(userId: number): Promise<AuthenticatedUser | null> {
  const userRes = await dbQuery<{
    id: number;
    public_id: string;
    email: string;
    full_name: string;
    user_type: UserType;
    account_status: string;
  }>(
    `SELECT id, public_id, email, full_name, user_type, account_status
     FROM users
     WHERE id = $1`,
    [userId]
  );

  const row = userRes.rows[0];
  if (!row || row.account_status !== 'active') {
    return null;
  }

  const permRes = await dbQuery<{ role_code: string; permission_code: string }>(
    `SELECT role_code, permission_code
     FROM v_active_user_permissions
     WHERE user_id = $1`,
    [userId]
  );

  const roles = Array.from(new Set(permRes.rows.map((r) => r.role_code)));
  const permissions = Array.from(new Set(permRes.rows.map((r) => r.permission_code)));

  return {
    id: Number(row.id),
    publicId: row.public_id,
    email: row.email,
    fullName: row.full_name,
    userType: row.user_type,
    roles,
    permissions,
  };
}

export function extractSessionCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    if (key === 'baust_session') {
      const value = part.slice(eqIndex + 1).trim();
      return value ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

export async function requireAuth(
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const header = req.headers.authorization;
  const bearerToken =
    header && header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : null;
  const token = bearerToken || extractSessionCookie(req.headers.cookie);
  if (!token) {
    res.status(401).json({ error: 'Authentication required (missing session token).' });
    return;
  }

  const payload = verifySessionToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Invalid or expired session token.' });
    return;
  }

  try {
    const user = await loadAuthenticatedUser(payload.sub);
    if (!user) {
      res.status(401).json({ error: 'Account inactive or not found.' });
      return;
    }
    req.user = user;
    next();
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      res.status(503).json({
        error: error.message,
        missingEnvVars: error.missingEnvVars,
        driverAvailable: error.driverAvailable,
      });
      return;
    }
    console.error('Auth verification error:', error);
    res.status(500).json({ error: 'Failed to verify authentication.' });
  }
}

export function requirePermission(permissionCode: string) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!req.user.permissions.includes(permissionCode)) {
      res.status(403).json({
        error: `Forbidden: missing required permission '${permissionCode}'.`,
      });
      return;
    }
    next();
  };
}
