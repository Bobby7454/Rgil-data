import crypto from 'node:crypto';
import type { Request } from 'express';
import { db, runInTransaction, writeAuditLog } from './db.ts';

export type UserRole = 'super_admin' | 'admin';

export interface UserPermissions {
  canView: boolean;
  canAdd: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canBulkUpload: boolean;
  canAknuSync: boolean;
  canExport: boolean;
}

export interface DbUserRow {
  id: string;
  username: string;
  full_name: string;
  role: UserRole;
  password_hash: string;
  is_active: number;
  must_change_password: number;
  can_view: number;
  can_add: number;
  can_edit: number;
  can_delete: number;
  can_bulk_upload: number;
  can_aknu_sync: number;
  can_export: number;
  failed_attempts: number;
  locked_until: number | null;
  last_login_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicUser {
  id: string;
  username: string;
  fullName: string;
  role: UserRole;
  isActive: boolean;
  mustChangePassword: boolean;
  permissions: UserPermissions;
  failedAttempts?: number;
  lockedUntil?: number | null;
  lastLoginAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  activeSessions?: number;
}

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours absolute expiry
const SESSION_IDLE_MS = 4 * 60 * 60 * 1000; // 4 hours idle timeout
const MAX_FAILED_ATTEMPTS = 5;
const ACCOUNT_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

// Signing secret for session token HMAC binding (process.env or ephemeral random fallback)
const SESSION_SECRET =
  (process.env.SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');

// Precomputed dummy scrypt hash to prevent username enumeration via timing side-channel
const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(24).toString('hex'));

export const USERNAME_REGEX = /^[a-zA-Z0-9._-]{3,40}$/;

export function validateUsername(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase();
  if (!USERNAME_REGEX.test(cleaned)) {
    return 'Username must be 3–40 characters using only letters, numbers, dots, underscores, or hyphens.';
  }
  return null;
}

export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== 'string' || password.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (password.length > 128) {
    return 'Password must not exceed 128 characters.';
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasDigitOrSymbol = /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/.test(password);
  if (!hasLetter || !hasDigitOrSymbol) {
    return 'Password must include both letters and at least one number or symbol.';
  }
  return null;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    if (salt.length === 0 || expected.length !== SCRYPT_KEYLEN) return false;
    const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function verifyPasswordConstantTime(password: string, storedHash: string | null): boolean {
  if (!storedHash) {
    // Perform real scrypt work against dummy hash to equalize response latency
    verifyPassword(password, DUMMY_PASSWORD_HASH);
    return false;
  }
  return verifyPassword(password, storedHash);
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHmac('sha256', SESSION_SECRET).update(rawToken).digest('hex');
}

export function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  return (req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

export function toPublicUser(row: DbUserRow, activeSessions?: number): PublicUser {
  const isSuper = row.role === 'super_admin';
  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    role: row.role,
    isActive: row.is_active === 1,
    mustChangePassword: row.must_change_password === 1,
    permissions: isSuper
      ? {
          canView: true,
          canAdd: true,
          canEdit: true,
          canDelete: true,
          canBulkUpload: true,
          canAknuSync: true,
          canExport: true,
        }
      : {
          canView: row.can_view === 1,
          canAdd: row.can_add === 1,
          canEdit: row.can_edit === 1,
          canDelete: row.can_delete === 1,
          canBulkUpload: row.can_bulk_upload === 1,
          canAknuSync: row.can_aknu_sync === 1,
          canExport: row.can_export === 1,
        },
    failedAttempts: row.failed_attempts,
    lockedUntil: row.locked_until,
    lastLoginAt: row.last_login_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(typeof activeSessions === 'number' ? { activeSessions } : {}),
  };
}

export function countSuperAdmins(): number {
  const row = db
    .prepare("SELECT COUNT(*) as cnt FROM users WHERE role = 'super_admin' AND is_active = 1")
    .get() as { cnt: number };
  return Number(row?.cnt || 0);
}

export function isEnvSuperAdminConfigured(): boolean {
  const envUser = (process.env.SUPER_ADMIN_USERNAME || '').trim();
  const envPass = (process.env.SUPER_ADMIN_PASSWORD || '').trim();
  return Boolean(envUser && envPass);
}

/**
 * If SUPER_ADMIN_USERNAME and SUPER_ADMIN_PASSWORD are set in the Linux server environment,
 * ensure that Super Admin account exists on boot (never printing credentials to logs).
 */
export function bootstrapSuperAdminFromEnv(): void {
  const envUser = (process.env.SUPER_ADMIN_USERNAME || '').trim().toLowerCase();
  const envPass = (process.env.SUPER_ADMIN_PASSWORD || '').trim();
  if (!envUser || !envPass) return;

  if (validateUsername(envUser)) {
    console.warn('SUPER_ADMIN_USERNAME does not meet username format requirements; skipping env bootstrap.');
    return;
  }

  const existingSuperCount = countSuperAdmins();
  if (existingSuperCount > 0) return;

  const now = new Date().toISOString();
  const id = `sa_${crypto.randomBytes(8).toString('hex')}`;
  const passwordHash = hashPassword(envPass);

  runInTransaction(() => {
    db.prepare(`
      INSERT INTO users (
        id, username, full_name, role, password_hash,
        is_active, must_change_password,
        can_view, can_add, can_edit, can_delete, can_bulk_upload, can_aknu_sync, can_export,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, 'super_admin', ?, 1, 1, 1, 1, 1, 1, 1, 1, 1, 'env_bootstrap', ?, ?)
    `).run(id, envUser, 'Super Administrator', passwordHash, now, now);

    writeAuditLog({
      actorId: id,
      actorUsername: envUser,
      actorRole: 'super_admin',
      action: 'SUPER_ADMIN_BOOTSTRAPPED',
      target: envUser,
      details: 'Initial super admin provisioned from server environment variables.',
    });
  });
}

export function createSessionForUser(userId: string, ipAddress: string, userAgent: string): string {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;

  // Opportunistic cleanup of expired sessions
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);

  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, ip_address, user_agent, created_at, last_seen_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(tokenHash, userId, ipAddress.slice(0, 64), userAgent.slice(0, 200), now, now, expiresAt);

  return rawToken;
}

export function resolveSessionUser(rawToken: string): { user: PublicUser; tokenHash: string } | null {
  if (!rawToken || rawToken.length < 32 || rawToken.length > 256) return null;
  const tokenHash = hashSessionToken(rawToken);
  const now = Date.now();

  const session = db
    .prepare('SELECT token_hash, user_id, last_seen_at, expires_at FROM sessions WHERE token_hash = ?')
    .get(tokenHash) as
    | { token_hash: string; user_id: string; last_seen_at: number; expires_at: number }
    | undefined;

  if (!session) return null;
  if (session.expires_at <= now || now - session.last_seen_at > SESSION_IDLE_MS) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }

  const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(session.user_id) as
    | DbUserRow
    | undefined;
  if (!userRow || userRow.is_active !== 1) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }

  // Refresh idle timestamp at most once per minute to minimize write amplification
  if (now - session.last_seen_at > 60_000) {
    db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(now, tokenHash);
  }

  return { user: toPublicUser(userRow), tokenHash };
}

export function revokeSessionByHash(tokenHash: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function revokeAllUserSessions(userId: string, exceptTokenHash?: string): void {
  if (exceptTokenHash) {
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(
      userId,
      exceptTokenHash,
    );
  } else {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }
}

// Sliding-window IP rate limiter for login and setup endpoints
const ipAttempts = new Map<string, number[]>();
const IP_WINDOW_MS = 15 * 60 * 1000;
const IP_MAX_ATTEMPTS = 20;

export function checkIpRateLimit(ip: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - IP_WINDOW_MS;
  if (ipAttempts.size > 5000) {
    for (const [key, timestamps] of ipAttempts.entries()) {
      const recent = timestamps.filter((ts) => ts > cutoff);
      if (recent.length === 0) ipAttempts.delete(key);
      else ipAttempts.set(key, recent);
    }
  }
  const list = (ipAttempts.get(ip) || []).filter((ts) => ts > cutoff);
  if (list.length >= IP_MAX_ATTEMPTS) {
    const oldest = list[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + IP_WINDOW_MS - now) / 1000));
    ipAttempts.set(ip, list);
    return { allowed: false, retryAfterSec };
  }
  list.push(now);
  ipAttempts.set(ip, list);
  return { allowed: true, retryAfterSec: 0 };
}

export function clearIpRateLimit(ip: string): void {
  ipAttempts.delete(ip);
}

export function recordFailedLoginAttempt(userRow: DbUserRow, ipAddress: string): { locked: boolean } {
  const nextCount = (userRow.failed_attempts || 0) + 1;
  const shouldLock = nextCount >= MAX_FAILED_ATTEMPTS;
  const lockedUntil = shouldLock ? Date.now() + ACCOUNT_LOCKOUT_MS : null;

  db.prepare(
    'UPDATE users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?',
  ).run(nextCount, lockedUntil, new Date().toISOString(), userRow.id);

  writeAuditLog({
    actorId: userRow.id,
    actorUsername: userRow.username,
    actorRole: userRow.role,
    action: shouldLock ? 'ACCOUNT_LOCKED' : 'LOGIN_FAILED',
    target: userRow.username,
    details: shouldLock
      ? `Account locked for 15 minutes after ${nextCount} consecutive failed sign-in attempts.`
      : `Invalid password attempt (${nextCount}/${MAX_FAILED_ATTEMPTS}).`,
    ipAddress,
  });

  return { locked: shouldLock };
}

export function recordSuccessfulLogin(userRow: DbUserRow, ipAddress: string): void {
  const now = new Date().toISOString();
  db.prepare(
    'UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, updated_at = ? WHERE id = ?',
  ).run(now, now, userRow.id);

  writeAuditLog({
    actorId: userRow.id,
    actorUsername: userRow.username,
    actorRole: userRow.role,
    action: 'LOGIN_SUCCESS',
    target: userRow.username,
    details: 'Signed in successfully.',
    ipAddress,
  });
}
