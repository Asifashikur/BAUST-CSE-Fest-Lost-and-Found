import { getAppPort, getMissingPostgresEnvVars, getPostgresConfig } from '../config/env.ts';
import { getPool, withTransaction } from '../db/pool.ts';
import {
  hashPassword,
  loadAuthenticatedUser,
  verifyPassword,
} from '../middleware/auth.ts';
import { recordAuditLog } from '../services/audit.ts';

const TARGET_USER_ID = 9;
const TARGET_EMAIL = 'coordinator.1795283233697@baust.edu.bd';
const MIN_PASSWORD_LENGTH = 12;

function validatePasswordStrength(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
  }
  if (password.trim() !== password) {
    return 'Password must not start or end with whitespace.';
  }
  if (!/[a-z]/.test(password)) {
    return 'Password must include at least one lowercase letter.';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Password must include at least one uppercase letter.';
  }
  if (!/[0-9]/.test(password)) {
    return 'Password must include at least one digit.';
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return 'Password must include at least one special character.';
  }
  return null;
}

function promptMaskedInput(promptLabel: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Interactive TTY terminal is required for masked password input.'));
      return;
    }

    process.stdout.write(promptLabel);
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    if (typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
    }
    stdin.resume();
    stdin.setEncoding('utf8');

    let buffer = '';

    const cleanup = () => {
      stdin.removeListener('data', onData);
      if (typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
    };

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          // Ctrl+C
          cleanup();
          process.stdout.write('\n');
          reject(new Error('Password recovery cancelled by operator.'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(buffer);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        // Ignore control characters other than newline/backspace/Ctrl+C
        if (ch.charCodeAt(0) < 32) {
          continue;
        }
        buffer += ch;
        process.stdout.write('*');
      }
    };

    stdin.on('data', onData);
  });
}

async function verifyHttpLoginIfServerRunning(
  email: string,
  password: string
): Promise<{ checked: boolean; ok: boolean; status?: number; roles?: string[]; permissionCount?: number }> {
  const port = getAppPort();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);

  try {
    const loginRes = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
      signal: controller.signal,
    });
    if (!loginRes.ok) {
      return { checked: true, ok: false, status: loginRes.status };
    }
    const loginJson = (await loginRes.json()) as {
      token?: string;
      user?: { roles?: string[]; permissions?: string[] };
    };
    if (!loginJson.token) {
      return { checked: true, ok: false, status: loginRes.status };
    }
    const meRes = await fetch(`http://127.0.0.1:${port}/api/auth/me`, {
      headers: { Authorization: `Bearer ${loginJson.token}` },
      signal: controller.signal,
    });
    return {
      checked: true,
      ok: meRes.ok,
      status: meRes.status,
      roles: loginJson.user?.roles ?? [],
      permissionCount: loginJson.user?.permissions?.length ?? 0,
    };
  } catch {
    return { checked: false, ok: false };
  } finally {
    clearTimeout(timeout);
  }
}

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    console.error(
      'Security error: Do not pass passwords or extra arguments on the command line. Run with no arguments.'
    );
    process.exitCode = 1;
    return;
  }

  const missingEnv = getMissingPostgresEnvVars();
  const pgConfig = getPostgresConfig();
  if (!pgConfig || missingEnv.length > 0) {
    console.error(
      `Database configuration missing (${missingEnv.join(', ') || 'DATABASE_URL'}). Set DATABASE_URL in your server environment before running this script.`
    );
    process.exitCode = 1;
    return;
  }

  console.log('=== BAUST CSE Fest Smart Lost & Found — Super Admin CLI Password Recovery ===');
  console.log(`Target User ID : ${TARGET_USER_ID}`);
  console.log(`Target Email   : ${TARGET_EMAIL}`);
  console.log('Scope          : Updates ONLY password_hash and updated_at; preserves all roles, permissions, and records.\n');

  let newPassword = '';
  let confirmPassword = '';

  try {
    newPassword = await promptMaskedInput('Enter new Super Admin password (min 12 chars, upper/lower/digit/symbol): ');
    const policyError = validatePasswordStrength(newPassword);
    if (policyError) {
      console.error(`Validation failed: ${policyError}`);
      process.exitCode = 1;
      return;
    }

    confirmPassword = await promptMaskedInput('Confirm new Super Admin password: ');
    if (newPassword !== confirmPassword) {
      console.error('Validation failed: Password confirmation does not match.');
      process.exitCode = 1;
      return;
    }

    const passwordHash = await hashPassword(newPassword);

    const outcome = await withTransaction(async (client) => {
      const userRes = await client.query<{
        id: number;
        email: string;
        full_name: string;
        user_type: string;
        account_status: string;
      }>(
        `SELECT id, email, full_name, user_type, account_status
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [TARGET_USER_ID]
      );

      const userRow = userRes.rows[0];
      if (!userRow) {
        throw new Error(`Target user ID ${TARGET_USER_ID} was not found.`);
      }
      if (userRow.email !== TARGET_EMAIL) {
        throw new Error(
          `Safety check failed: user ID ${TARGET_USER_ID} email (${userRow.email}) does not match expected ${TARGET_EMAIL}.`
        );
      }
      if (userRow.user_type !== 'staff' || userRow.account_status !== 'active') {
        throw new Error(
          `Safety check failed: user ID ${TARGET_USER_ID} must be active staff (got type=${userRow.user_type}, status=${userRow.account_status}).`
        );
      }

      const rolesRes = await client.query<{ code: string }>(
        `SELECT r.code
         FROM user_roles ur
         JOIN roles r ON r.id = ur.role_id
         WHERE ur.user_id = $1
           AND ur.is_active = TRUE
           AND (ur.expires_at IS NULL OR ur.expires_at > NOW())
         ORDER BY r.code ASC`,
        [TARGET_USER_ID]
      );

      const activeRoles = rolesRes.rows.map((r) => r.code);
      if (!activeRoles.includes('super_admin')) {
        throw new Error(
          `Safety check failed: user ID ${TARGET_USER_ID} does not hold an active super_admin role.`
        );
      }

      const updateRes = await client.query<{
        id: number;
        email: string;
        updated_at: string;
      }>(
        `UPDATE users
         SET password_hash = $1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING id, email, updated_at`,
        [passwordHash, TARGET_USER_ID]
      );

      await recordAuditLog(
        {
          actorUserId: TARGET_USER_ID,
          actorRoleSnapshot: activeRoles.join(','),
          action: 'SUPER_ADMIN_PASSWORD_RESET',
          entityType: 'users',
          entityId: TARGET_USER_ID,
          oldValues: null,
          newValues: {
            recovery_mode: 'cli_interactive',
            email: TARGET_EMAIL,
            preserved_roles: activeRoles,
          },
        },
        client
      );

      return {
        updated: updateRes.rows[0],
        activeRoles,
      };
    });

    // Post-commit verification: confirm scrypt hash verification & RBAC permissions
    const pool = await getPool();
    const verifyRowRes = await pool.query<{ password_hash: string; account_status: string }>(
      `SELECT password_hash, account_status FROM users WHERE id = $1`,
      [TARGET_USER_ID]
    );
    const verifyRow = verifyRowRes.rows[0];
    const hashMatches = verifyRow ? await verifyPassword(newPassword, verifyRow.password_hash) : false;
    const authProfile = await loadAuthenticatedUser(TARGET_USER_ID);

    if (!hashMatches || !authProfile || !authProfile.roles.includes('super_admin')) {
      throw new Error('Post-reset credential verification failed.');
    }

    const httpCheck = await verifyHttpLoginIfServerRunning(TARGET_EMAIL, newPassword);

    console.log('\n[PASS] Super Admin password updated transactionally.');
    console.log(`       User ID          : ${outcome.updated.id}`);
    console.log(`       Email            : ${outcome.updated.email}`);
    console.log(`       Updated At       : ${outcome.updated.updated_at}`);
    console.log(`       Preserved Roles  : ${authProfile.roles.join(', ')}`);
    console.log(`       Permissions      : ${authProfile.permissions.length} active`);
    console.log(`       Audit Event      : SUPER_ADMIN_PASSWORD_RESET recorded`);
    console.log(`       scrypt Verify    : PASS`);
    if (httpCheck.checked) {
      console.log(
        `       HTTP Login Check : ${httpCheck.ok ? 'PASS' : 'FAIL'} (status=${httpCheck.status}, permissions=${httpCheck.permissionCount ?? 0})`
      );
      if (!httpCheck.ok) {
        process.exitCode = 1;
      }
    } else {
      console.log('       HTTP Login Check : Skipped (local server not listening during CLI run)');
    }
  } catch (error) {
    console.error(
      '\n[FAIL] Password recovery aborted:',
      error instanceof Error ? error.message : 'Unknown error'
    );
    process.exitCode = 1;
  } finally {
    newPassword = '';
    confirmPassword = '';
    try {
      const pool = await getPool();
      await pool.end();
    } catch {
      // Pool was not initialized
    }
  }
}

void main();
