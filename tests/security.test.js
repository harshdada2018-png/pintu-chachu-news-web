import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canManageStaffTarget,
  checkReporterArticleOwnership,
  revokeTokenSignature,
  isTokenSignatureRevoked,
  checkEdgeRateLimit,
  evaluateOtpAttempt
} from '../functions/api/securityGuards.js';
import { formatPublishedTime } from '../src/utils/dateFormatter.js';
import { t } from '../src/services/uiTranslations.js';

/**
 * Minimal in-memory D1 mock supporting the exact SQL statements used by securityGuards.js.
 */
function createMockD1() {
  const revoked = new Map();
  const rateLimits = new Map();
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...params) {
          args = params;
          return this;
        },
        async run() {
          if (/INSERT OR REPLACE INTO revoked_tokens/i.test(sql)) {
            revoked.set(String(args[0]), Number(args[1]));
          } else if (/DELETE FROM revoked_tokens/i.test(sql)) {
            const now = Number(args[0]);
            for (const [k, exp] of revoked.entries()) {
              if (exp <= now) revoked.delete(k);
            }
          } else if (/INSERT OR REPLACE INTO edge_rate_limits/i.test(sql)) {
            rateLimits.set(String(args[0]), { count: 1, reset_at: Number(args[1]) });
          } else if (/UPDATE edge_rate_limits SET count/i.test(sql)) {
            const row = rateLimits.get(String(args[1]));
            if (row) row.count = Number(args[0]);
          }
          return { success: true };
        },
        async first() {
          if (/FROM revoked_tokens/i.test(sql)) {
            const exp = revoked.get(String(args[0]));
            return exp && exp > Number(args[1]) ? { hit: 1 } : null;
          }
          if (/FROM edge_rate_limits/i.test(sql)) {
            return rateLimits.get(String(args[0])) || null;
          }
          return null;
        }
      };
    }
  };
}

test('RBAC: Developer > Primary Admin > Secondary Admin > Editor/Reporter', () => {
  const developer = { role: 'developer', email: 'dev@publicspark.in' };
  const primaryAdmin = { role: 'admin', email: 'publicspark.in@gmail.com' };
  const secondaryAdmin = { role: 'admin', email: 'kalpana@gmail.com' };
  const otherSecondary = { role: 'admin', email: 'admin2@gmail.com' };
  const editor = { role: 'editor', email: 'editor@publicspark.in' };

  assert.equal(canManageStaffTarget(developer, primaryAdmin), true);
  assert.equal(canManageStaffTarget(developer, secondaryAdmin), true);
  assert.equal(canManageStaffTarget(primaryAdmin, secondaryAdmin), true);
  assert.equal(canManageStaffTarget(primaryAdmin, developer), false);

  assert.equal(canManageStaffTarget(secondaryAdmin, primaryAdmin), false);
  assert.equal(canManageStaffTarget(secondaryAdmin, otherSecondary), false);
  assert.equal(canManageStaffTarget(secondaryAdmin, editor), true);
  assert.equal(canManageStaffTarget(editor, secondaryAdmin), false);
});

test('Reporter ownership lock blocks editing other authors or published stories', () => {
  const reporterA = { role: 'reporter', email: 'a@publicspark.in' };
  const editor = { role: 'editor', email: 'ed@publicspark.in' };

  assert.equal(checkReporterArticleOwnership(reporterA, null).allowed, true);
  assert.equal(
    checkReporterArticleOwnership(reporterA, { authorEmail: 'a@publicspark.in', status: 'pending' }).allowed,
    true
  );

  const crossAuthor = checkReporterArticleOwnership(reporterA, { authorEmail: 'b@publicspark.in', status: 'pending' });
  assert.equal(crossAuthor.allowed, false);
  assert.equal(crossAuthor.status, 403);

  const publishedOwn = checkReporterArticleOwnership(reporterA, { authorEmail: 'a@publicspark.in', status: 'published' });
  assert.equal(publishedOwn.allowed, false);
  assert.equal(publishedOwn.status, 403);

  assert.equal(
    checkReporterArticleOwnership(editor, { authorEmail: 'a@publicspark.in', status: 'published' }).allowed,
    true
  );
});

test('Atomic revoked_tokens table retains >100 revocations without dropping older entries', async () => {
  const db = createMockD1();
  const now = 1_700_000_000_000;
  for (let i = 0; i < 150; i++) {
    await revokeTokenSignature(db, `sig-${i}`, now + 60_000, now);
  }
  assert.equal(await isTokenSignatureRevoked(db, 'sig-0', now + 1000), true);
  assert.equal(await isTokenSignatureRevoked(db, 'sig-149', now + 1000), true);
  assert.equal(await isTokenSignatureRevoked(db, 'sig-0', now + 70_000), false);
});

test('Edge rate limiter enforces maxRequests per window and resets after window', async () => {
  const db = createMockD1();
  const start = 1_700_000_000_000;
  for (let i = 0; i < 5; i++) {
    const res = await checkEdgeRateLimit(db, 'translate:1.2.3.4', 5, 60_000, start + i * 100);
    assert.equal(res.allowed, true);
  }
  const blocked = await checkEdgeRateLimit(db, 'translate:1.2.3.4', 5, 60_000, start + 1000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);

  const afterReset = await checkEdgeRateLimit(db, 'translate:1.2.3.4', 5, 60_000, start + 61_000);
  assert.equal(afterReset.allowed, true);
});

test('Localization: All 19 languages format dates safely and international UI falls back to English', () => {
  const langs = ['en', 'hi', 'bn', 'mr', 'te', 'ta', 'gu', 'kn', 'ml', 'pa', 'or', 'as', 'ur', 'fr', 'it', 'ja', 'id', 'zh-TW', 'ru'];
  for (const lang of langs) {
    const out = formatPublishedTime('2025-01-15T10:00:00Z', lang);
    assert.ok(typeof out === 'string' && out.length > 0, `Expected non-empty date for ${lang}`);
  }
  const zhUi = t('factChecked', 'zh-TW');
  assert.equal(/[\u0900-\u097F]/.test(zhUi), false);
});

test('OTP verification burns OTP and returns 429 on 5th failed attempt while allowing valid OTP', async () => {
  const eq = (a, b) => String(a) === String(b);
  const now = 1_700_000_000_000;
  let rec = { otp: '654321', expiresAt: now + 300_000, attempts: 0 };

  for (let i = 1; i <= 4; i++) {
    const res = await evaluateOtpAttempt({ otpRecord: rec, submittedOtp: '000000', timingSafeEqualFn: eq, nowMs: now });
    assert.equal(res.valid, false);
    assert.equal(res.status, 400);
    assert.equal(res.action, 'update');
    rec = res.nextRecord;
  }

  const fifth = await evaluateOtpAttempt({ otpRecord: rec, submittedOtp: '000000', timingSafeEqualFn: eq, nowMs: now });
  assert.equal(fifth.valid, false);
  assert.equal(fifth.status, 429);
  assert.equal(fifth.action, 'delete');

  const ok = await evaluateOtpAttempt({ otpRecord: { otp: '654321', expiresAt: now + 300_000, attempts: 2 }, submittedOtp: '654321', timingSafeEqualFn: eq, nowMs: now });
  assert.equal(ok.valid, true);
  assert.equal(ok.status, 200);
});

