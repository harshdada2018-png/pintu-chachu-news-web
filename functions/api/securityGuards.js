/**
 * PublicSpark Edge Security Guards
 * Pure + D1-backed security primitives shared by Cloudflare Pages Functions and automated tests.
 */

export const PRIMARY_ADMIN_EMAILS = new Set(['admin@publicspark.in', 'publicspark.in@gmail.com']);

/**
 * Enforces RBAC hierarchy: Developer > Primary Admin > Secondary Admin > Editor/Reporter.
 */
export function canManageStaffTarget(actorSession, target) {
  if (!actorSession || !target) return false;
  if (target.role === 'developer') return false;
  if (actorSession.role === 'developer') return true;
  if (actorSession.role !== 'admin') return false;
  const targetIsPrimary = PRIMARY_ADMIN_EMAILS.has(String(target.email || '').toLowerCase());
  const actorIsPrimary = PRIMARY_ADMIN_EMAILS.has(String(actorSession.email || '').toLowerCase());
  if (targetIsPrimary) return false;
  if (target.role === 'admin' && !actorIsPrimary) return false;
  return true;
}

/**
 * Prevents a reporter from overwriting another author's article or modifying already-published stories.
 */
export function checkReporterArticleOwnership(session, existingArt) {
  if (!session || !['reporter', 'editor', 'admin', 'developer'].includes(session.role)) {
    return { allowed: false, status: 401, error: 'Unauthorized' };
  }
  if (session.role !== 'reporter' || !existingArt) {
    return { allowed: true };
  }
  let parsedData = null;
  if (existingArt.data_json) {
    try {
      parsedData = JSON.parse(existingArt.data_json);
    } catch {
      parsedData = null;
    }
  }
  const ownerEmail = String(
    existingArt.authorEmail ||
    parsedData?.authorEmail ||
    parsedData?.author?.email ||
    ''
  ).trim().toLowerCase();
  const actorEmail = String(session.email || '').trim().toLowerCase();

  if (!ownerEmail || !actorEmail || ownerEmail !== actorEmail) {
    return {
      allowed: false,
      status: 403,
      error: 'Forbidden: Reporters can only edit their own articles.'
    };
  }
  if (String(existingArt.status || parsedData?.status || '').toLowerCase() === 'published') {
    return {
      allowed: false,
      status: 403,
      error: 'Forbidden: Published articles cannot be directly modified by a reporter.'
    };
  }
  return { allowed: true };
}

/**
 * Atomically revokes a token signature in D1 without a 100-item JSON array cap or read-modify-write race.
 */
export async function revokeTokenSignature(db, sig, expMs, nowMs = Date.now()) {
  if (!db || !sig) return false;
  await db.prepare('CREATE TABLE IF NOT EXISTS revoked_tokens (sig TEXT PRIMARY KEY, exp INTEGER NOT NULL)').run();
  await db.prepare('INSERT OR REPLACE INTO revoked_tokens (sig, exp) VALUES (?, ?)').bind(String(sig), Number(expMs)).run();
  await db.prepare('DELETE FROM revoked_tokens WHERE exp <= ?').bind(Number(nowMs)).run();
  return true;
}

/**
 * Checks whether a token signature has been revoked and not yet expired.
 */
export async function isTokenSignatureRevoked(db, sig, nowMs = Date.now()) {
  if (!db || !sig) return false;
  try {
    const row = await db.prepare('SELECT 1 AS hit FROM revoked_tokens WHERE sig = ? AND exp > ?').bind(String(sig), Number(nowMs)).first();
    if (row && row.hit) return true;
  } catch (err) {
    if (!/no such table/i.test(String(err?.message || ''))) throw err;
  }
  return false;
}

/**
 * D1-backed per-IP sliding window rate limiter for public endpoints (e.g., /api/translate).
 */
export async function checkEdgeRateLimit(db, bucketKey, maxRequests = 40, windowMs = 60000, nowMs = Date.now()) {
  if (!db || !bucketKey) return { allowed: true, remaining: maxRequests, retryAfterSec: 0 };
  await db.prepare('CREATE TABLE IF NOT EXISTS edge_rate_limits (ip_bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)').run();

  const row = await db.prepare('SELECT count, reset_at FROM edge_rate_limits WHERE ip_bucket = ?').bind(String(bucketKey)).first();
  if (!row || Number(row.reset_at) <= nowMs) {
    const resetAt = nowMs + windowMs;
    await db.prepare('INSERT OR REPLACE INTO edge_rate_limits (ip_bucket, count, reset_at) VALUES (?, 1, ?)').bind(String(bucketKey), resetAt).run();
    return { allowed: true, remaining: Math.max(0, maxRequests - 1), retryAfterSec: 0 };
  }

  const nextCount = Number(row.count || 0) + 1;
  if (nextCount > maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((Number(row.reset_at) - nowMs) / 1000));
    return { allowed: false, remaining: 0, retryAfterSec };
  }

  await db.prepare('UPDATE edge_rate_limits SET count = ? WHERE ip_bucket = ?').bind(nextCount, String(bucketKey)).run();
  return { allowed: true, remaining: Math.max(0, maxRequests - nextCount), retryAfterSec: 0 };
}

/**
 * Verifies a 6-digit OTP record with a strict failed-attempt lockout (default 5 attempts).
 * Burns the OTP record once maxAttempts is reached and returns 429.
 */
export async function evaluateOtpAttempt({
  otpRecord,
  submittedOtp,
  timingSafeEqualFn,
  maxAttempts = 5,
  nowMs = Date.now()
}) {
  if (!otpRecord || !otpRecord.otp || nowMs > Number(otpRecord.expiresAt || 0)) {
    return { valid: false, status: 400, error: 'Invalid or expired OTP code.', action: 'none' };
  }
  const currentAttempts = Number(otpRecord.attempts || 0);
  if (currentAttempts >= maxAttempts) {
    return { valid: false, status: 429, error: 'Too many failed OTP attempts. Please request a new OTP.', action: 'delete' };
  }
  const cleanSubmitted = String(submittedOtp || '').trim();
  if (!timingSafeEqualFn(otpRecord.otp, cleanSubmitted)) {
    const nextAttempts = currentAttempts + 1;
    if (nextAttempts >= maxAttempts) {
      return { valid: false, status: 429, error: 'Too many failed OTP attempts. Please request a new OTP.', action: 'delete' };
    }
    return {
      valid: false,
      status: 400,
      error: 'Invalid or expired OTP code.',
      action: 'update',
      nextRecord: { ...otpRecord, attempts: nextAttempts }
    };
  }
  return { valid: true, status: 200, action: 'delete' };
}

