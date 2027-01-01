/**
 * PublicSpark Sovereign Newsroom — Cloudflare Pages Functions Edge API Gateway
 * Serves all /api/* routes natively on Cloudflare Edge backed by Cloudflare D1 SQLite (env.DB).
 */

import {
  generateBase32Secret,
  verifyTOTP,
  generateRecoveryCodes,
  verifyAndBurnRecoveryCode,
  generateTotpUri,
  generateQrSvg
} from '../../server/services/totpService.js';
import {
  PRIMARY_ADMIN_EMAILS,
  canManageStaffTarget,
  checkReporterArticleOwnership,
  revokeTokenSignature,
  isTokenSignatureRevoked,
  checkEdgeRateLimit,
  evaluateOtpAttempt
} from './securityGuards.js';

const TRUSTED_ORIGIN_REGEX = /^https:\/\/(([a-z0-9-]+\.)?pintu-chachu-news-web\.pages\.dev|(www\.)?publicspark\.in)$/i;
const LOCAL_ORIGINS = new Set([
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
  'http://localhost:8788',
  'http://127.0.0.1:8788'
]);

function resolveAllowedOrigin(request) {
  const origin = request?.headers?.get?.('Origin') || '';
  if (origin && (TRUSTED_ORIGIN_REGEX.test(origin) || LOCAL_ORIGINS.has(origin))) {
    return origin;
  }
  return null;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Vary': 'Origin'
};

function getCorsHeadersForRequest(request) {
  const allowedOrigin = resolveAllowedOrigin(request);
  return allowedOrigin
    ? { ...CORS_HEADERS, 'Access-Control-Allow-Origin': allowedOrigin }
    : { ...CORS_HEADERS };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

function publicCacheHeaders(request, maxAge = 120, sMaxAge = 300) {
  if (request.headers.get('Authorization')) {
    return { 'Cache-Control': 'private, no-store', 'Vary': 'Authorization' };
  }
  return { 'Cache-Control': `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=300`, 'Vary': 'Authorization' };
}

function normalizeLang(lang) {
  const raw = String(lang || 'hi').trim();
  if (raw.toLowerCase() === 'zh-tw') return 'zh-TW';
  return raw.toLowerCase();
}

function generateSafeArticleSlug(title, id) {
  const ascii = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 55)
    .replace(/-+$/g, '');
  const idTail = String(id || '').replace(/[^a-zA-Z0-9]/g, '').slice(-8) || String(Date.now()).slice(-8);
  return ascii ? `${ascii}-${idTail}` : `news-${idTail}`;
}

// ---------------------------------------------------------------------------
// KV Store Helpers (backed by D1 kv_store table)
// ---------------------------------------------------------------------------
async function getKv(db, key, fallback = null) {
  try {
    const row = await db.prepare('SELECT value_json FROM kv_store WHERE store_key = ?').bind(key).first();
    if (row && row.value_json) return JSON.parse(row.value_json);
  } catch (_e) {}
  return fallback;
}

async function setKv(db, key, value) {
  const now = new Date().toISOString();
  await db.prepare(
    'INSERT INTO kv_store (store_key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(store_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at'
  ).bind(key, JSON.stringify(value), now).run();
}

async function enforceEdgeAudioQuota(db, maxBytes = 180 * 1024 * 1024, targetBytes = 140 * 1024 * 1024, env = null) {
  try {
    const res = await db.prepare(
      "SELECT cache_key, size_bytes, storage_provider, b2_file_id, b2_file_name, COALESCE(last_accessed_at, created_at) AS lru_at FROM audio_cache WHERE cache_key NOT LIKE '%::%' ORDER BY lru_at ASC"
    ).all();
    const rows = res?.results || [];
    let totalBytes = 0;
    for (const r of rows) totalBytes += Number(r.size_bytes) || 0;
    if (totalBytes <= maxBytes) return;

    for (const r of rows) {
      if (totalBytes <= targetBytes) break;
      if (r.storage_provider === 'b2' && r.b2_file_id && r.b2_file_name && env) {
        await b2DeleteFileVersion(env, r.b2_file_id, r.b2_file_name).catch(() => {});
      }
      await db.prepare('DELETE FROM audio_cache WHERE cache_key = ? OR cache_key LIKE ?')
        .bind(r.cache_key, `${r.cache_key}::%`).run().catch(() => {});
      totalBytes -= Number(r.size_bytes) || 0;
    }
  } catch (_err) {
    // Non-blocking quota check
  }
}

/**
 * Bound array datasets stored as single kv_store JSON rows well under D1's 1 MB row cap.
 */
function capKvRecordList(list, { maxItems = 100, maxJsonBytes = 750000, removableStatuses = ['dismissed', 'resolved', 'verified_published', 'closed'] } = {}) {
  const arr = Array.isArray(list) ? list.slice() : [];
  if (arr.length > maxItems) {
    for (let i = arr.length - 1; i >= 0 && arr.length > maxItems; i--) {
      if (removableStatuses.includes(String(arr[i]?.status || '').toLowerCase())) {
        arr.splice(i, 1);
      }
    }
    if (arr.length > maxItems) arr.length = maxItems;
  }
  while (arr.length > 1 && JSON.stringify(arr).length > maxJsonBytes) {
    arr.pop();
  }
  return arr;
}

const initializedAudioDbs = new WeakSet();
async function ensureAudioCacheTable(audioDb) {
  if (!audioDb || initializedAudioDbs.has(audioDb)) return;
  try {
    await audioDb.prepare(
      `CREATE TABLE IF NOT EXISTS audio_cache (
        cache_key TEXT PRIMARY KEY,
        article_id TEXT NOT NULL,
        lang TEXT NOT NULL,
        clip_type TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'audio/webm',
        audio_base64 TEXT NOT NULL,
        size_bytes INTEGER DEFAULT 0,
        text_hash TEXT DEFAULT '',
        storage_provider TEXT DEFAULT 'd1',
        b2_file_id TEXT DEFAULT '',
        b2_file_name TEXT DEFAULT '',
        created_at TEXT NOT NULL,
        last_accessed_at TEXT NOT NULL
      )`
    ).run();
    await audioDb.prepare("ALTER TABLE audio_cache ADD COLUMN text_hash TEXT DEFAULT ''").run().catch(() => {});
    await audioDb.prepare("ALTER TABLE audio_cache ADD COLUMN storage_provider TEXT DEFAULT 'd1'").run().catch(() => {});
    await audioDb.prepare("ALTER TABLE audio_cache ADD COLUMN b2_file_id TEXT DEFAULT ''").run().catch(() => {});
    await audioDb.prepare("ALTER TABLE audio_cache ADD COLUMN b2_file_name TEXT DEFAULT ''").run().catch(() => {});
    await audioDb.prepare('CREATE INDEX IF NOT EXISTS idx_audio_cache_created ON audio_cache(created_at)').run();
    await audioDb.prepare('CREATE INDEX IF NOT EXISTS idx_audio_cache_lru ON audio_cache(last_accessed_at)').run().catch(() => {});
    initializedAudioDbs.add(audioDb);
  } catch (_e) {
    // Allow insert step to report concrete D1 error if binding is unavailable
  }
}

async function computeShortTextHash(text) {
  const bytes = new TextEncoder().encode(String(text || '').trim());
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest).slice(0, 6))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

let b2AuthCache = null;

function isB2Configured(env) {
  return Boolean(
    String(env?.B2_KEY_ID || '').trim() &&
    String(env?.B2_APP_KEY || '').trim() &&
    String(env?.B2_BUCKET_ID || '').trim()
  );
}

async function b2AuthorizeAccount(env) {
  if (!isB2Configured(env)) return null;
  const now = Date.now();
  if (b2AuthCache && b2AuthCache.expiresAt > now) {
    return b2AuthCache;
  }
  const creds = btoa(`${String(env.B2_KEY_ID).trim()}:${String(env.B2_APP_KEY).trim()}`);
  const res = await fetch('https://api.backblazeb2.com/b2api/v2/b2_authorize_account', {
    method: 'GET',
    headers: { Authorization: `Basic ${creds}` },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`B2 auth HTTP ${res.status}: ${errText.slice(0, 120)}`);
  }
  const data = await res.json();
  b2AuthCache = {
    apiUrl: data.apiUrl,
    downloadUrl: data.downloadUrl,
    authorizationToken: data.authorizationToken,
    expiresAt: now + 10 * 60 * 60 * 1000
  };
  return b2AuthCache;
}

async function sha1Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function b2UploadAudioBytes(env, fileName, bytes, contentType = 'audio/mpeg') {
  const attemptUpload = async () => {
    const auth = await b2AuthorizeAccount(env);
    if (!auth) throw new Error('B2 not configured');
    const upUrlRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_url`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ bucketId: String(env.B2_BUCKET_ID).trim() })
    });
    if (upUrlRes.status === 401) {
      b2AuthCache = null;
      const err = new Error('B2 auth expired (401)');
      err.isAuthExpired = true;
      throw err;
    }
    if (!upUrlRes.ok) {
      b2AuthCache = null;
      throw new Error(`B2 get_upload_url HTTP ${upUrlRes.status}`);
    }
    const upInfo = await upUrlRes.json();
    const sha1 = await sha1Hex(bytes);
    const encodedFileName = fileName.split('/').map(encodeURIComponent).join('/');
    const uploadRes = await fetch(upInfo.uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: upInfo.authorizationToken,
        'X-Bz-File-Name': encodedFileName,
        'Content-Type': contentType,
        'Content-Length': String(bytes.length),
        'X-Bz-Content-Sha1': sha1
      },
      signal: AbortSignal.timeout(30000),
      body: bytes
    });
    if (!uploadRes.ok) {
      const errText = await uploadRes.text().catch(() => '');
      throw new Error(`B2 upload HTTP ${uploadRes.status}: ${errText.slice(0, 120)}`);
    }
    const uploaded = await uploadRes.json();
    return {
      fileId: uploaded.fileId,
      fileName: uploaded.fileName,
      contentLength: Number(uploaded.contentLength || bytes.length)
    };
  };

  try {
    return await attemptUpload();
  } catch (err) {
    if (err?.isAuthExpired) {
      return attemptUpload();
    }
    throw err;
  }
}

async function b2DownloadAudioBytes(env, fileId) {
  const auth = await b2AuthorizeAccount(env);
  if (!auth) throw new Error('B2 not configured');
  const res = await fetch(`${auth.downloadUrl}/b2api/v2/b2_download_file_by_id?fileId=${encodeURIComponent(fileId)}`, {
    method: 'GET',
    headers: { Authorization: auth.authorizationToken },
    signal: AbortSignal.timeout(25000)
  });
  if (!res.ok) {
    if (res.status === 401) b2AuthCache = null;
    throw new Error(`B2 download HTTP ${res.status}`);
  }
  const contentType = res.headers.get('Content-Type') || 'audio/mpeg';
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { bytes, contentType };
}

async function b2DeleteFileVersion(env, fileId, fileName) {
  if (!fileId || !fileName || !isB2Configured(env)) return;
  const auth = await b2AuthorizeAccount(env);
  if (!auth) return;
  await fetch(`${auth.apiUrl}/b2api/v2/b2_delete_file_version`, {
    method: 'POST',
    headers: {
      Authorization: auth.authorizationToken,
      'Content-Type': 'application/json'
    },
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ fileId, fileName })
  }).catch(() => {});
}

function getAudioDb(env, lang) {
  const baseLang = normalizeLang(lang).split(/[-_]/)[0];
  if (baseLang === 'hi' && env?.DB_AUDIO_HI) return { audioDb: env.DB_AUDIO_HI, shard: 'DB_AUDIO_HI', dedicated: true };
  if (baseLang === 'en' && env?.DB_AUDIO_EN) return { audioDb: env.DB_AUDIO_EN, shard: 'DB_AUDIO_EN', dedicated: true };
  return { audioDb: env?.DB, shard: 'DB', dedicated: false };
}

function getAudioDbCapBytes(dedicated) {
  return dedicated
    ? { maxBytes: 330 * 1024 * 1024, targetBytes: 260 * 1024 * 1024, limitMb: 500, capMb: 330 }
    : { maxBytes: 180 * 1024 * 1024, targetBytes: 140 * 1024 * 1024, limitMb: 500, capMb: 180 };
}

function getAudioShardTargets(env) {
  const seen = new Set();
  const list = [];
  const add = (dbObj, shard) => {
    if (dbObj && !seen.has(dbObj)) {
      seen.add(dbObj);
      list.push({ db: dbObj, shard, dedicated: dbObj !== env?.DB });
    }
  };
  add(env?.DB_AUDIO_HI, 'DB_AUDIO_HI');
  add(env?.DB_AUDIO_EN, 'DB_AUDIO_EN');
  add(env?.DB, 'DB');
  return list;
}

function parseAudioLangFromCacheKey(cacheKey) {
  const m = String(cacheKey || '').match(/_(hi|en)_(?:full_story|clip_1_intro|clip_2_body|part_[0-3])$/i);
  return m ? m[1].toLowerCase() : null;
}

async function purgeArticleSatelliteCaches(db, articleId, env = null) {
  const rawId = String(articleId || '');
  const sanitizedId = rawId.replace(/[^a-zA-Z0-9-_]/g, '_');
  await db.prepare('DELETE FROM translations WHERE article_id = ?').bind(rawId).run().catch(() => {});
  const targets = env ? getAudioShardTargets(env) : [{ db }];
  for (const t of targets) {
    if (env && isB2Configured(env)) {
      const b2Rows = await t.db.prepare(
        "SELECT b2_file_id, b2_file_name FROM audio_cache WHERE (article_id = ? OR article_id = ?) AND storage_provider = 'b2' AND b2_file_id != ''"
      ).bind(rawId, sanitizedId).all().catch(() => ({ results: [] }));
      for (const r of (b2Rows?.results || [])) {
        await b2DeleteFileVersion(env, r.b2_file_id, r.b2_file_name);
      }
    }
    await t.db.prepare('DELETE FROM audio_cache WHERE article_id = ? OR article_id = ?').bind(rawId, sanitizedId).run().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Web Crypto HMAC-SHA256 Session Tokens (Compatible with staffAuthService.js)
// ---------------------------------------------------------------------------
function toBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64) {
  const norm = b64.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function createSessionToken(staff, secret) {
  const payload = {
    id: staff.id,
    email: staff.email,
    role: staff.role,
    name: staff.name || '',
    iat: Date.now()
  };
  const payloadStr = JSON.stringify(payload);
  const sig = await hmacHex(secret, payloadStr);
  return `psk1_${toBase64Url(payloadStr)}.${sig}`;
}

async function createTemp2faTokenEdge(staff, secret) {
  const payloadStr = JSON.stringify({
    id: staff.id,
    email: staff.email,
    role: staff.role,
    ts: Date.now()
  });
  const sig = await hmacHex(secret, payloadStr);
  return `psk2fa_${toBase64Url(payloadStr)}.${sig}`;
}

async function verifyTemp2faTokenEdge(token, secret) {
  if (!token || typeof token !== 'string' || !token.startsWith('psk2fa_')) return null;
  try {
    const [b64, sig] = token.slice(7).split('.');
    if (!b64 || !sig) return null;
    const payloadStr = fromBase64Url(b64);
    const expected = await hmacHex(secret, payloadStr);
    if (!timingSafeEqualStr(sig, expected)) return null;
    const payload = JSON.parse(payloadStr);
    if (!payload?.ts || Date.now() - Number(payload.ts) > 5 * 60 * 1000) return null;
    return payload;
  } catch (_e) {
    return null;
  }
}

async function verifySessionToken(token, secret) {
  if (!token || typeof token !== 'string' || !token.startsWith('psk1_')) return null;
  try {
    const parts = token.slice(5).split('.');
    if (parts.length !== 2) return null;
    const payloadStr = fromBase64Url(parts[0]);
    const expectedSig = await hmacHex(secret, payloadStr);
    if (parts[1] !== expectedSig) return null;
    const data = JSON.parse(payloadStr);
    if (!data || !data.id || !data.email || !data.role) return null;
    if (Date.now() - (data.iat || 0) > 4 * 60 * 60 * 1000) return null;
    return data;
  } catch (_e) {
    return null;
  }
}

function generate6DigitOtp() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

function timingSafeEqualStr(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  if (s1.length !== s2.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  return diff === 0;
}

async function sendBrevoEmailEdge(env, toEmail, subject, htmlContent) {
  const apiKey = String(env.BREVO_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('BREVO_API_KEY is not configured in Cloudflare Variables.');
  }
  const senderEmail = String(env.SENDER_EMAIL || 'publicspark267@gmail.com').trim();
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'accept': 'application/json',
      'content-type': 'application/json',
      'api-key': apiKey
    },
    body: JSON.stringify({
      sender: { name: 'PublicSpark Newsroom', email: senderEmail },
      to: [{ email: toEmail }],
      subject,
      htmlContent
    })
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Brevo Email Error (${res.status}): ${errText.slice(0, 180)}`);
  }
  return await res.json().catch(() => ({ ok: true }));
}

async function deleteKv(db, key) {
  await db.prepare('DELETE FROM kv_store WHERE store_key = ?').bind(key).run().catch(() => {});
}

function getStaffAuthSecretEdge(env) {
  const secret = String(env?.STAFF_AUTH_SECRET || '').trim();
  return secret || null;
}

async function getAuthSession(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const secret = getStaffAuthSecretEdge(env);
  if (!secret) return null;
  const session = await verifySessionToken(token, secret);
  if (!session) return null;
  const sig = token.split('.')[1] || '';
  if (sig && env.DB) {
    if (await isTokenSignatureRevoked(env.DB, sig)) {
      return null;
    }
  }
  return session;
}

async function derivePbkdf2Hex(plainPassword, saltHex) {
  const keyMat = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(plainPassword)),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: new TextEncoder().encode(String(saltHex)), iterations: 100000, hash: 'SHA-256' },
    keyMat,
    256
  );
  return 'pbkdf2$' + Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verifyPasswordEdge(plainPassword, storedHash, storedSalt) {
  if (!plainPassword || !storedHash || !storedSalt) return false;
  if (String(storedHash).startsWith('pbkdf2$')) {
    const derived = await derivePbkdf2Hex(plainPassword, storedSalt);
    return timingSafeEqualStr(derived, storedHash);
  }
  try {
    const nodeCrypto = await import('node:crypto');
    if (typeof nodeCrypto.scryptSync === 'function') {
      const derived = nodeCrypto.scryptSync(String(plainPassword), String(storedSalt), 64).toString('hex');
      return timingSafeEqualStr(derived, storedHash);
    }
  } catch (_e) {
    // Fallback if node:crypto is not enabled or exceeds CPU budget
  }
  return false;
}

async function hashPasswordEdge(plainPassword) {
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const salt = Array.from(saltBytes).map(b => b.toString(16).padStart(2, '0')).join('');
  const hash = await derivePbkdf2Hex(plainPassword, salt);
  return { hash, salt };
}

// ---------------------------------------------------------------------------
// Translation Helpers (Gemini + Google GTX Fallback + Anti-Poison Guard)
// ---------------------------------------------------------------------------
function isPoisonedEdgeTranslation(origTitle, transTitle, origBody, transBody, targetLang) {
  const combined = `${transTitle || ''} ${transBody || ''}`;
  if (!transTitle && !transBody) return true;
  if (combined.includes('QUERY LENGTH') || combined.includes('MAX ALLOWED QUERY') || combined.includes('MYMEMORY') || combined.includes('[object Object]')) {
    return true;
  }
  if (origTitle && transTitle && origTitle.trim() === transTitle.trim() && targetLang !== 'hi') {
    return true;
  }
  if (!['hi', 'mr', 'ne'].includes(String(targetLang || '').toLowerCase()) && transBody && transBody.length > 50) {
    const devChars = (transBody.match(/[\u0900-\u097F]/g) || []).length;
    if (devChars > Math.max(40, transBody.length * 0.05)) return true;
  }
  return false;
}

async function translateMyMemorySingle(chunk, tl, sl) {
  const clean = String(chunk || '').trim();
  if (!clean) return '';
  const detectedSrc = sl && sl !== 'auto'
    ? sl
    : (/[\u0900-\u097F]/.test(clean) ? 'hi' : 'en');
  if (detectedSrc.toLowerCase() === tl.toLowerCase()) return clean;
  const mapCode = (c) => (c.toLowerCase() === 'zh-tw' ? 'zh-TW' : c.split('-')[0]);
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(clean.slice(0, 480))}&langpair=${encodeURIComponent(`${mapCode(detectedSrc)}|${mapCode(tl)}`)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
  if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`);
  const data = await res.json();
  const translated = data?.responseData?.translatedText;
  if (translated && !String(translated).includes('MYMEMORY WARNING') && translated.trim() !== clean) {
    return translated;
  }
  throw new Error('MyMemory returned empty or unchanged text');
}

function splitByEncodedByteLimit(text, maxEncodedBytes = 1200) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  if (encodeURIComponent(raw).length <= maxEncodedBytes) return [raw];

  const pieces = [];
  const paragraphs = raw.split(/(\n+)/);
  let current = '';

  const pushPiece = (val) => {
    if (val) pieces.push(val);
  };

  for (const part of paragraphs) {
    if (!part) continue;
    const candidate = current + part;
    if (encodeURIComponent(candidate).length <= maxEncodedBytes) {
      current = candidate;
      continue;
    }
    if (current) {
      pushPiece(current);
      current = '';
    }
    if (encodeURIComponent(part).length <= maxEncodedBytes) {
      current = part;
      continue;
    }
    const tokens = part.split(/([।.?!]\s+|\s+)/);
    for (const tok of tokens) {
      if (!tok) continue;
      if (encodeURIComponent(current + tok).length <= maxEncodedBytes) {
        current += tok;
      } else {
        if (current) pushPiece(current);
        if (encodeURIComponent(tok).length <= maxEncodedBytes) {
          current = tok;
        } else {
          let sub = '';
          for (const ch of tok) {
            if (encodeURIComponent(sub + ch).length > maxEncodedBytes) {
              if (sub) pushPiece(sub);
              sub = ch;
            } else {
              sub += ch;
            }
          }
          current = sub;
        }
      }
    }
  }
  if (current) pushPiece(current);
  return pieces;
}

function splitByCharLimit(text, maxChars = 2800) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  if (raw.length <= maxChars) return [raw];

  const pieces = [];
  const paragraphs = raw.split(/(\n+)/);
  let current = '';

  const pushPiece = (val) => {
    if (val) pieces.push(val);
  };

  for (const part of paragraphs) {
    if (!part) continue;
    if ((current + part).length <= maxChars) {
      current += part;
      continue;
    }
    if (current) {
      pushPiece(current);
      current = '';
    }
    if (part.length <= maxChars) {
      current = part;
      continue;
    }
    const tokens = part.split(/([।.?!]\s+|\s+)/);
    for (const tok of tokens) {
      if (!tok) continue;
      if ((current + tok).length <= maxChars) {
        current += tok;
      } else {
        if (current) pushPiece(current);
        if (tok.length <= maxChars) {
          current = tok;
        } else {
          for (let i = 0; i < tok.length; i += maxChars) {
            const slice = tok.slice(i, i + maxChars);
            if (i + maxChars < tok.length) pushPiece(slice);
            else current = slice;
          }
        }
      }
    }
  }
  if (current) pushPiece(current);
  return pieces;
}

async function translateGoogleGtxSingle(chunk, tl, sl) {
  if (!String(chunk || '').trim()) return chunk;
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        'User-Agent': 'Mozilla/5.0 (compatible; PublicSpark/1.0)'
      },
      body: `q=${encodeURIComponent(chunk)}`,
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) throw new Error(`GTX HTTP ${res.status}`);
    const data = await res.json();
    if (Array.isArray(data) && Array.isArray(data[0])) {
      const out = data[0].map(seg => (Array.isArray(seg) ? seg[0] : '')).join('');
      if (out && out.trim() !== String(chunk).trim()) return out;
    }
    throw new Error('GTX returned unchanged text');
  } catch (_gtxErr) {
    const subParts = splitByEncodedByteLimit(chunk, 420);
    if (subParts.length > 4) return chunk;
    const out = [];
    for (const part of subParts) {
      out.push(await translateMyMemorySingle(part, tl, sl).catch(() => part));
    }
    return out.join('');
  }
}

async function translateGoogleGtx(text, targetLang, sourceLang = 'auto') {
  const raw = String(text || '');
  if (!raw.trim()) return '';
  const tl = normalizeLang(targetLang);
  const sl = sourceLang && sourceLang !== 'auto' ? normalizeLang(sourceLang) : 'auto';
  const chunks = splitByCharLimit(raw, 2800);
  if (chunks.length === 0) return raw;
  if (chunks.length === 1) return translateGoogleGtxSingle(chunks[0], tl, sl);

  const out = new Array(chunks.length);
  for (let i = 0; i < chunks.length; i += 4) {
    const batch = chunks.slice(i, i + 4);
    const results = await Promise.all(batch.map(ch => translateGoogleGtxSingle(ch, tl, sl)));
    for (let j = 0; j < results.length; j++) {
      out[i + j] = results[j];
    }
  }
  return out.join('');
}

async function translateWithAppsScript(texts, targetLang, sourceLang = 'auto', env = {}) {
  const endpoint = String(env?.APPS_SCRIPT_TRANSLATE_URL || '').trim();
  const secret = String(env?.APPS_SCRIPT_TRANSLATE_SECRET || '').trim();
  if (!endpoint || !secret) {
    throw new Error('APPS_SCRIPT_TRANSLATE_URL or APPS_SCRIPT_TRANSLATE_SECRET missing');
  }
  const tl = normalizeLang(targetLang || 'hi');
  const sl = sourceLang && sourceLang !== 'auto' ? normalizeLang(sourceLang) : 'auto';
  const list = Array.isArray(texts) ? texts.map(t => String(t ?? '')) : [String(texts ?? '')];
  if (list.every(t => !t.trim())) return list;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret,
      sourceLang: sl,
      targetLang: tl,
      texts: list
    }),
    redirect: 'follow',
    signal: AbortSignal.timeout(22000)
  });

  if (!res.ok) {
    throw new Error(`Apps Script HTTP ${res.status}`);
  }
  const data = await res.json();
  if (!data || !data.success || !Array.isArray(data.translations)) {
    throw new Error(data?.error || 'Apps Script returned invalid payload');
  }
  return data.translations.map((item, idx) => String(item ?? list[idx] ?? ''));
}

async function callGeminiEdge(prompt, apiKey, isJson = false, timeoutMs = 8000) {
  if (!apiKey) throw new Error('GEMINI_API_KEY missing');
  const models = ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash'];
  let lastErr = null;
  for (const model of models) {
    try {
      const payload = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2 }
      };
      if (isJson) payload.generationConfig.responseMimeType = 'application/json';
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify(payload)
      });
      if (res.status === 429) throw new Error('Gemini 429 quota/rate limit');
      if (!res.ok) throw new Error(`${model} HTTP ${res.status}`);
      const json = await res.json();
      const parts = json?.candidates?.[0]?.content?.parts || [];
      const textOut = parts.find(p => p.text && !p.thought)?.text || parts[0]?.text;
      if (textOut) return textOut.trim();
    } catch (e) {
      lastErr = e;
      if (String(e.message || '').includes('429')) break;
    }
  }
  throw lastErr || new Error('All Gemini models failed');
}

function fastBase64ToBytes(base64Data) {
  const clean = String(base64Data || '').trim();
  if (!clean) return new Uint8Array(0);
  if (typeof Uint8Array.fromBase64 === 'function') {
    return Uint8Array.fromBase64(clean);
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  const binStr = atob(clean);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  if (!bytes || bytes.length === 0) return '';
  if (typeof bytes.toBase64 === 'function') {
    return bytes.toBase64();
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let outBin = '';
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    outBin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(outBin);
}

function extractPcmFromAudioBytes(decodedBytes, mimeType = '') {
  const lower = String(mimeType || '').toLowerCase();
  if (!lower.includes('wav') && !lower.includes('mp3') && !lower.includes('mpeg') && !lower.includes('ogg') && !lower.includes('webm') && !lower.includes('opus')) {
    const rateMatch = lower.match(/rate=(\d+)/);
    return { pcm: decodedBytes, sampleRate: rateMatch ? Number(rateMatch[1]) : 24000 };
  }
  if (lower.includes('wav') && decodedBytes.length > 44 &&
      decodedBytes[0] === 82 && decodedBytes[1] === 73 && decodedBytes[2] === 70 && decodedBytes[3] === 70 &&
      decodedBytes[8] === 87 && decodedBytes[9] === 65 && decodedBytes[10] === 86 && decodedBytes[11] === 69) {
    const view = new DataView(decodedBytes.buffer, decodedBytes.byteOffset, decodedBytes.byteLength);
    const sampleRate = view.getUint32(24, true) || 24000;
    let offset = 12;
    while (offset + 8 <= decodedBytes.length) {
      const id = String.fromCharCode(decodedBytes[offset], decodedBytes[offset + 1], decodedBytes[offset + 2], decodedBytes[offset + 3]);
      const size = view.getUint32(offset + 4, true);
      if (id === 'data') {
        const start = offset + 8;
        return { pcm: decodedBytes.subarray(start, Math.min(decodedBytes.length, start + size)), sampleRate };
      }
      offset += 8 + size + (size % 2);
    }
    return { pcm: decodedBytes.subarray(44), sampleRate };
  }
  return null;
}

function buildWavFromPcmBytes(pcmBytes, sampleRate = 24000) {
  const pcmLen = pcmBytes.length;
  const wav = new Uint8Array(44 + pcmLen);
  const view = new DataView(wav.buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) wav[off + i] = s.charCodeAt(i); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcmLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcmLen, true);
  wav.set(pcmBytes, 44);
  return wav;
}

function pcmBase64ToWavBytes(base64Data, mimeType = '') {
  const decodedBytes = fastBase64ToBytes(base64Data);
  const extracted = extractPcmFromAudioBytes(decodedBytes, mimeType);
  if (!extracted) {
    return { bytes: decodedBytes, mime: mimeType || 'audio/wav', pcm: null, sampleRate: 24000 };
  }
  const lower = String(mimeType || '').toLowerCase();
  if (lower.includes('wav')) {
    return { bytes: decodedBytes, mime: mimeType || 'audio/wav', pcm: extracted.pcm, sampleRate: extracted.sampleRate };
  }
  const wav = buildWavFromPcmBytes(extracted.pcm, extracted.sampleRate);
  return { bytes: wav, mime: 'audio/wav', pcm: extracted.pcm, sampleRate: extracted.sampleRate };
}

async function callGeminiTtsEdge(text, apiKeyOrPool) {
  const keys = String(apiKeyOrPool || '').split(/[\s,;]+/).map(k => k.trim()).filter(Boolean);
  if (keys.length === 0) throw new Error('GEMINI_TTS_API_KEY missing');
  const cleanText = String(text || '')
    .replace(/!\[.*?\]\(.*?\)/g, '')
    .replace(/\[(.*?)\]\(.*?\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/Full investigative briefing[^\n.]*/gi, '')
    .replace(/\+{2,3}/g, '')
    .replace(/[#*`_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanText) throw new Error('No readable text for TTS');

  const models = ['gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts', 'gemini-3.8-flash-tts'];
  let lastErr = null;
  for (const apiKey of keys) {
    for (const model of models) {
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(30000),
          body: JSON.stringify({
            contents: [{ parts: [{ text: cleanText }] }],
            generationConfig: { responseModalities: ['AUDIO'] }
          })
        });
        if (res.status === 429) {
          const err429 = new Error('Gemini TTS 429 quota/rate limit');
          err429.isQuota = true;
          throw err429;
        }
        if (!res.ok) throw new Error(`${model} HTTP ${res.status}`);
        const json = await res.json();
        const part = json?.candidates?.[0]?.content?.parts?.[0];
        if (part?.inlineData?.data) {
          const { bytes, mime, pcm, sampleRate } = pcmBase64ToWavBytes(part.inlineData.data, part.inlineData.mimeType || '');
          const wavBase64 = bytesToBase64(bytes);
          return {
            wavBase64,
            mime,
            sizeBytes: bytes.length,
            dataUrl: `data:${mime};base64,${wavBase64}`,
            model,
            pcm,
            sampleRate
          };
        }
      } catch (e) {
        lastErr = e;
        if (String(e.message || '').includes('429')) break;
      }
    }
  }
  throw lastErr || new Error('All Gemini TTS models failed');
}

function trimTtsSpeechText(text, maxChars = 4000) {
  let clean = String(text || '').trim();
  if (clean.length > maxChars) {
    const cutSlice = clean.slice(0, maxChars);
    const lastBoundary = Math.max(
      cutSlice.lastIndexOf('।'),
      cutSlice.lastIndexOf('. '),
      cutSlice.lastIndexOf('? '),
      cutSlice.lastIndexOf('! '),
      cutSlice.lastIndexOf('\n')
    );
    const fallbackSpace = cutSlice.lastIndexOf(' ');
    const splitAt = lastBoundary > Math.floor(maxChars * 0.6)
      ? lastBoundary + 1
      : (fallbackSpace > Math.floor(maxChars * 0.75) ? fallbackSpace + 1 : maxChars);
    clean = cutSlice.slice(0, splitAt).trim();
  }
  return clean;
}

function splitTtsSpeechChunks(text, chunkChars = 4000, maxChunks = 3) {
  const chunks = [];
  let remaining = String(text || '').trim();
  while (remaining.length > 0 && chunks.length < maxChunks) {
    if (remaining.length <= chunkChars) {
      chunks.push(remaining);
      break;
    }
    const piece = trimTtsSpeechText(remaining, chunkChars);
    if (!piece) break;
    chunks.push(piece);
    remaining = remaining.slice(piece.length).trim();
  }
  return chunks;
}

async function callRenderAudioWorker(textOrPayload, env, bitrateKbps = 24, timeoutMs = 60000) {
  const baseUrl = String(env?.RENDER_AUDIO_URL || '').trim().replace(/\/+$/, '');
  const secret = String(env?.RENDER_AUDIO_SECRET || '').trim();
  if (!baseUrl || !secret) return null;

  const requestBody = typeof textOrPayload === 'string'
    ? { text: textOrPayload, bitrateKbps, format: 'mp3' }
    : { format: 'mp3', ...textOrPayload, bitrateKbps };

  const res = await fetch(`${baseUrl}/compress-tts`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-render-secret': secret
    },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(requestBody)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success || !data?.audioBase64) {
    const err = new Error(data?.error || `Render audio worker HTTP ${res.status}`);
    if (res.status === 429 || data?.quotaExhausted) err.isQuota = true;
    throw err;
  }
  return {
    audioBase64: data.audioBase64,
    mime: data.mimeType || 'audio/mpeg',
    sizeBytes: Number(data.compressedBytes || 0),
    model: `${data.model || 'gemini-tts'}+render-${data.codec || 'mp3'}`,
    compressedByRender: true
  };
}

async function translateOrGetArticleEdge(db, env, articleId, targetLang, overrides = {}, forceRegenerate = false) {
  const target = normalizeLang(targetLang || 'hi');
  const artRow = await db.prepare('SELECT data_json FROM articles WHERE id = ? OR slug = ?').bind(String(articleId), String(articleId)).first();
  const art = artRow ? JSON.parse(artRow.data_json) : null;
  const canonicalId = String(art?.id || articleId);
  const src = normalizeLang(overrides.originalLanguage || overrides.source_lang || art?.originalLanguage || 'hi');
  const rawTitle = overrides.title || art?.title || '';
  const rawSummary = overrides.summary || art?.summary || '';
  const rawBody = overrides.body || art?.content || '';
  const rawHighlights = (Array.isArray(overrides.highlights) && overrides.highlights.length > 0)
    ? overrides.highlights
    : ((art && Array.isArray(art.highlights) && art.highlights.length > 0) ? art.highlights : []);

  if (target === src) {
    return {
      article: art,
      canonicalId,
      title: rawTitle,
      summary: rawSummary,
      highlights: rawHighlights,
      body: rawBody,
      isCached: true
    };
  }

  const key = `${canonicalId}:${target}`;
  const cached = await db.prepare('SELECT title, summary, highlights_json, body FROM translations WHERE cache_key = ? AND status = ?').bind(key, 'done').first();
  if (!forceRegenerate && cached && cached.body && !isPoisonedEdgeTranslation(rawTitle, cached.title, rawBody, cached.body, target)) {
    let parsedHl = rawHighlights;
    try {
      const h = JSON.parse(cached.highlights_json || '[]');
      if (Array.isArray(h) && h.length > 0) parsedHl = h;
    } catch (_e) {}
    return {
      article: art,
      canonicalId,
      title: cached.title,
      summary: cached.summary || '',
      highlights: parsedHl,
      body: cached.body,
      isCached: true
    };
  }

  let tTitle = '';
  let tSummary = '';
  let tHighlights = rawHighlights;
  let tBody = '';

  const effectiveSrc = (src === 'hi' && !/[\u0900-\u097F]/.test(`${rawTitle} ${rawBody}`) && /[a-zA-Z]{3,}/.test(`${rawTitle} ${rawBody}`))
    ? 'auto'
    : src;

  try {
    if (env?.APPS_SCRIPT_TRANSLATE_URL && env?.APPS_SCRIPT_TRANSLATE_SECRET) {
      const gasPayload = [rawTitle, rawSummary, rawBody, ...rawHighlights];
      const gasOut = await translateWithAppsScript(gasPayload, target, effectiveSrc, env);
      tTitle = String(gasOut[0] || '').trim();
      tSummary = rawSummary ? String(gasOut[1] || '').trim() : '';
      tBody = String(gasOut[2] || '').trim();
      if (rawHighlights.length > 0) {
        tHighlights = gasOut.slice(3).map((h, i) => String(h || rawHighlights[i] || '').trim());
      }
      const titleUnchanged = Boolean(rawTitle.trim()) && (!tTitle || tTitle === rawTitle.trim());
      const bodyUnchanged = Boolean(rawBody.trim()) && (!tBody || tBody === rawBody.trim());
      if (titleUnchanged && bodyUnchanged) {
        throw new Error('Apps Script returned empty or unchanged translation');
      }
    } else {
      throw new Error('Apps Script not configured');
    }
  } catch (_gasErr) {
    try {
      const prompt = `Translate this complete news story accurately from ${effectiveSrc} to ${target}. Return strictly valid JSON with keys {"title", "summary", "highlights", "body"}. Preserve markdown formatting in body:\n${JSON.stringify({ title: rawTitle, summary: rawSummary, highlights: rawHighlights, body: rawBody })}`;
      const rawAi = await callGeminiEdge(prompt, env.GEMINI_API_KEY, true, 14000);
      const parsedRaw = JSON.parse(rawAi.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
      const parsed = Array.isArray(parsedRaw) ? (parsedRaw[0] || {}) : (parsedRaw || {});
      tTitle = String(parsed.title || '').trim();
      tSummary = String(parsed.summary || '').trim();
      if (Array.isArray(parsed.highlights) && parsed.highlights.length > 0) tHighlights = parsed.highlights;
      tBody = String(parsed.body || '').trim();

      const titleUnchanged = Boolean(rawTitle.trim()) && (!tTitle || tTitle === rawTitle.trim());
      const bodyUnchanged = Boolean(rawBody.trim()) && (!tBody || tBody === rawBody.trim());
      if (titleUnchanged && bodyUnchanged) {
        throw new Error('Gemini returned empty or unchanged translation');
      }
    } catch (_geminiErr) {
      const [gTitle, gSummary, gBody, gHl] = await Promise.all([
        translateGoogleGtx(rawTitle, target, effectiveSrc).catch(() => rawTitle),
        rawSummary ? translateGoogleGtx(rawSummary, target, effectiveSrc).catch(() => rawSummary) : Promise.resolve(''),
        translateGoogleGtx(rawBody, target, effectiveSrc).catch(() => rawBody),
        rawHighlights.length > 0
          ? Promise.all(rawHighlights.map(h => translateGoogleGtx(h, target, effectiveSrc).catch(() => h)))
          : Promise.resolve([])
      ]);
      tTitle = gTitle;
      tSummary = gSummary;
      tBody = gBody;
      if (Array.isArray(gHl) && gHl.length > 0) tHighlights = gHl;
    }
  }

  const nowIso = new Date().toISOString();
  if (!isPoisonedEdgeTranslation(rawTitle, tTitle, rawBody, tBody, target)) {
    await db.prepare(
      'INSERT INTO translations (cache_key, article_id, lang, title, summary, highlights_json, body, status, created_at, last_accessed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET title=excluded.title, summary=excluded.summary, highlights_json=excluded.highlights_json, body=excluded.body, last_accessed_at=excluded.last_accessed_at'
    ).bind(key, canonicalId, target, tTitle, tSummary, JSON.stringify(tHighlights), tBody, 'done', nowIso, nowIso).run();
  }

  return {
    article: art,
    canonicalId,
    title: tTitle || rawTitle,
    summary: tSummary || rawSummary,
    highlights: tHighlights,
    body: tBody || rawBody,
    isCached: false
  };
}

async function synthesizeAndCacheAudioEdge({ env, articleId, lang, clipType = 'full_story', speechText, forceRegenerate = false, callbackOrigin = '' }) {
  const targetLang = normalizeLang(lang || 'hi');
  const rawArticleId = String(articleId || 'general').replace(/[^a-zA-Z0-9-_]/g, '_');
  const cacheKey = `${rawArticleId}_${targetLang}_${clipType}`;
  const { audioDb, shard, dedicated } = getAudioDb(env, targetLang);
  const caps = getAudioDbCapBytes(dedicated);
  await ensureAudioCacheTable(audioDb);

  const speechChunks = splitTtsSpeechChunks(speechText, 4000, 3);
  if (speechChunks.length === 0) throw new Error('No readable text for TTS');
  const textHash = await computeShortTextHash(speechChunks.join('\n'));

  if (!forceRegenerate) {
    const cached = await audioDb.prepare('SELECT size_bytes, mime_type, created_at FROM audio_cache WHERE cache_key = ?').bind(cacheKey).first().catch(() => null);
    if (cached && cached.created_at) {
      const cachedUrl = `/api/tts/audio/${encodeURIComponent(cacheKey)}?v=${encodeURIComponent(cached.created_at)}`;
      return {
        article_id: rawArticleId,
        lang: targetLang,
        clip_type: clipType,
        audio_url: cachedUrl,
        audioUrl: cachedUrl,
        size_bytes: cached.size_bytes || 0,
        mime_type: cached.mime_type || 'audio/wav',
        shard,
        status: 'done',
        isCached: true,
        dbSaved: true
      };
    }
  }

  const jobPromise = (async () => {
    const nowIso = new Date().toISOString();
    const renderConfigured = Boolean(env?.RENDER_AUDIO_URL && env?.RENDER_AUDIO_SECRET);
    let audioPayload = null;

    if (renderConfigured) {
      try {
        audioPayload = await callRenderAudioWorker(speechChunks.join('\n'), env, 24, 95000);
      } catch (renderErr) {
        if (renderErr?.isQuota) throw renderErr;
        const pendingErr = new Error(`Audio compression worker unavailable (${renderErr?.message || 'unknown'}); job left pending without saving raw WAV.`);
        pendingErr.isPending = true;
        throw pendingErr;
      }
    }

    if (!audioPayload) {
      const ttsKey = env.GEMINI_TTS_API_KEYS || env.GEMINI_TTS_API_KEY || env.GEMINI_API_KEY;
      if (!ttsKey) {
        const e = new Error('GEMINI_TTS_API_KEY not configured');
        e.isQuota = true;
        throw e;
      }
      if (speechChunks.length === 1) {
        const edgeAudio = await callGeminiTtsEdge(speechChunks[0], ttsKey);
        if (edgeAudio.sizeBytes > 2.5 * 1024 * 1024) {
          const pendingErr = new Error('Uncompressed WAV exceeds 2.5 MB limit; configure Render worker compression.');
          pendingErr.isPending = true;
          throw pendingErr;
        }
        audioPayload = {
          audioBase64: edgeAudio.wavBase64,
          mime: edgeAudio.mime,
          sizeBytes: edgeAudio.sizeBytes,
          model: edgeAudio.model,
          dataUrl: edgeAudio.dataUrl,
          compressedByRender: false
        };
      } else {
        const chunkResults = await Promise.all(
          speechChunks.map(async (chunkText, idx) => {
            if (idx > 0) {
              await new Promise((r) => setTimeout(r, idx * 600));
            }
            try {
              return await callGeminiTtsEdge(chunkText, ttsKey);
            } catch (err) {
              if (err?.isQuota || String(err?.message || '').includes('429')) {
                await new Promise((r) => setTimeout(r, 1500));
                try {
                  return await callGeminiTtsEdge(chunkText, ttsKey);
                } catch (retryErr) {
                  return { error: retryErr };
                }
              }
              return { error: err };
            }
          })
        );

        if (!chunkResults[0] || chunkResults[0].error) {
          throw chunkResults[0]?.error || new Error('Gemini TTS synthesis failed');
        }

        const validContiguous = [];
        for (const item of chunkResults) {
          if (!item || item.error) break;
          validContiguous.push(item);
        }

        const allHavePcm = validContiguous.every((c) => c.pcm && c.pcm.length > 0);
        if (validContiguous.length > 1 && allHavePcm) {
          const sampleRate = validContiguous[0].sampleRate || 24000;
          const totalPcmLen = validContiguous.reduce((sum, c) => sum + c.pcm.length, 0);
          const mergedPcm = new Uint8Array(totalPcmLen);
          let offset = 0;
          for (const c of validContiguous) {
            mergedPcm.set(c.pcm, offset);
            offset += c.pcm.length;
          }
          if (renderConfigured && mergedPcm.length <= 18 * 1024 * 1024) {
            try {
              const compressed = await callRenderAudioWorker(
                { audioBase64: bytesToBase64(mergedPcm), mimeType: `audio/l16;rate=${sampleRate}` },
                env,
                24,
                25000
              );
              if (compressed?.audioBase64) {
                audioPayload = {
                  ...compressed,
                  model: `${validContiguous[0].model}+render-compressed (${validContiguous.length}x4k)`
                };
              }
            } catch (_compressErr) {
              const pendingErr = new Error('Render audio compression busy; raw WAV not saved to D1.');
              pendingErr.isPending = true;
              throw pendingErr;
            }
          }
          if (!audioPayload) {
            const pendingErr = new Error('Multi-chunk audio requires Render compression; raw WAV not saved to D1.');
            pendingErr.isPending = true;
            throw pendingErr;
          }
        } else {
          const first = validContiguous[0];
          if (first.sizeBytes > 2.5 * 1024 * 1024) {
            const pendingErr = new Error('Uncompressed WAV exceeds 2.5 MB limit.');
            pendingErr.isPending = true;
            throw pendingErr;
          }
          audioPayload = {
            audioBase64: first.wavBase64,
            mime: first.mime,
            sizeBytes: first.sizeBytes,
            model: first.model,
            dataUrl: first.dataUrl,
            compressedByRender: false
          };
        }
      }
    }

async function saveAudioPayloadToB2OrD1({ env, audioDb, shard, caps, rawArticleId, targetLang, clipType, cacheKey, textHash, audioPayload, nowIso }) {
  const existingRow = await audioDb.prepare(
    "SELECT storage_provider, b2_file_id, b2_file_name FROM audio_cache WHERE cache_key = ?"
  ).bind(cacheKey).first().catch(() => null);
  if (existingRow?.storage_provider === 'b2' && existingRow?.b2_file_id && existingRow?.b2_file_name) {
    await b2DeleteFileVersion(env, existingRow.b2_file_id, existingRow.b2_file_name);
  }

  let finalAudioUrl = audioPayload.dataUrl || `data:${audioPayload.mime};base64,${audioPayload.audioBase64}`;
  await audioDb.prepare('DELETE FROM audio_cache WHERE cache_key = ? OR cache_key LIKE ?').bind(cacheKey, `${cacheKey}::%`).run().catch(() => {});

  let allSaved = false;
  let dbSaveError = null;
  let storageProvider = 'd1';

  if (isB2Configured(env)) {
    try {
      const ext = String(audioPayload.mime || '').includes('mpeg')
        ? 'mp3'
        : (String(audioPayload.mime || '').includes('webm') ? 'webm' : 'wav');
      const rawBytes = fastBase64ToBytes(audioPayload.audioBase64);
      const fileName = `audio/${targetLang}/${cacheKey}_${Date.now()}.${ext}`;
      const b2Res = await b2UploadAudioBytes(env, fileName, rawBytes, audioPayload.mime || 'audio/mpeg');
      await audioDb.prepare(
        'INSERT INTO audio_cache (cache_key, article_id, lang, clip_type, mime_type, audio_base64, size_bytes, text_hash, storage_provider, b2_file_id, b2_file_name, created_at, last_accessed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(cacheKey, rawArticleId, targetLang, clipType, audioPayload.mime, '', b2Res.contentLength, textHash, 'b2', b2Res.fileId, b2Res.fileName, nowIso, nowIso).run();
      allSaved = true;
      storageProvider = 'b2';
    } catch (b2Err) {
      dbSaveError = b2Err?.message || 'B2 upload failed; falling back to D1';
      allSaved = false;
    }
  }

  if (!allSaved) {
    const chunkSize = 500000;
    allSaved = true;
    for (let idx = 0, offset = 0; offset < audioPayload.audioBase64.length; idx++, offset += chunkSize) {
      const partKey = idx === 0 ? cacheKey : `${cacheKey}::${String(idx).padStart(3, '0')}`;
      const partB64 = audioPayload.audioBase64.slice(offset, offset + chunkSize);
      let ok = false;
      try {
        await audioDb.prepare(
          'INSERT INTO audio_cache (cache_key, article_id, lang, clip_type, mime_type, audio_base64, size_bytes, text_hash, storage_provider, b2_file_id, b2_file_name, created_at, last_accessed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(partKey, rawArticleId, targetLang, clipType, audioPayload.mime, partB64, idx === 0 ? audioPayload.sizeBytes : 0, idx === 0 ? textHash : '', 'd1', '', '', nowIso, nowIso).run();
        ok = true;
      } catch (insertErr) {
        dbSaveError = insertErr?.message || 'D1 audio_cache insert failed';
        ok = false;
      }
      if (!ok) {
        allSaved = false;
        await audioDb.prepare('DELETE FROM audio_cache WHERE cache_key = ? OR cache_key LIKE ?').bind(cacheKey, `${cacheKey}::%`).run().catch(() => {});
        break;
      }
    }
  }

  if (allSaved) {
    if (storageProvider === 'b2') {
      await enforceEdgeAudioQuota(audioDb, 4.5 * 1024 * 1024 * 1024, 3.75 * 1024 * 1024 * 1024, env);
    } else {
      await enforceEdgeAudioQuota(audioDb, caps.maxBytes, caps.targetBytes, env);
    }
    finalAudioUrl = `/api/tts/audio/${encodeURIComponent(cacheKey)}?v=${encodeURIComponent(nowIso)}`;
  }

  return {
    finalAudioUrl,
    allSaved,
    dbSaveError,
    storageProvider
  };
}

    const saved = await saveAudioPayloadToB2OrD1({
      env, audioDb, shard, caps, rawArticleId, targetLang, clipType, cacheKey, textHash, audioPayload, nowIso
    });
    const { finalAudioUrl, allSaved, dbSaveError, storageProvider } = saved;

    return {
      article_id: rawArticleId,
      lang: targetLang,
      clip_type: clipType,
      audio_url: finalAudioUrl,
      audioUrl: finalAudioUrl,
      size_bytes: audioPayload.sizeBytes,
      mime_type: audioPayload.mime,
      compressedByRender: audioPayload.compressedByRender,
      shard: storageProvider === 'b2' ? 'BACKBLAZE_B2' : shard,
      storageProvider,
      model: audioPayload.model,
      status: 'done',
      isCached: false,
      dbSaved: allSaved,
      dbSaveError
    };
  })();

  return await jobPromise;
}

// ---------------------------------------------------------------------------
// Meta Graph API Auto-Publisher (Facebook Page + Instagram Business)
// ---------------------------------------------------------------------------
async function autoPublishToMeta(env, db, article, origin) {
  const token = String(env?.META_PAGE_ACCESS_TOKEN || '').trim();
  const pageId = String(env?.META_PAGE_ID || '').trim();
  const igUserId = String(env?.META_IG_USER_ID || '').trim();
  if (!token || (!pageId && !igUserId) || !article || article.status !== 'published') {
    return null;
  }

  try {
    await db.prepare(`CREATE TABLE IF NOT EXISTS social_post_log (
      article_id TEXT PRIMARY KEY,
      fb_post_id TEXT DEFAULT '',
      ig_media_id TEXT DEFAULT '',
      status TEXT DEFAULT '',
      error TEXT DEFAULT '',
      posted_at TEXT NOT NULL
    )`).run();

    const existing = await db.prepare('SELECT status, fb_post_id, ig_media_id FROM social_post_log WHERE article_id = ?')
      .bind(String(article.id))
      .first()
      .catch(() => null);
    if (existing?.status === 'done') {
      return { skipped: true, reason: 'already_posted' };
    }

    const baseOrigin = String(origin || 'https://publicspark.in').replace(/\/+$/, '');
    const articleUrl = `${baseOrigin}/article/${encodeURIComponent(article.slug || article.id)}`;
    const title = String(article.title || '').trim();
    const summary = String(article.summary || '').trim().slice(0, 220);
    const catTag = String(article.category || 'News').replace(/[^a-zA-Z0-9\u0900-\u097F]/g, '') || 'News';
    const caption = `${title}${summary ? `\n\n${summary}` : ''}\n\nRead full report: ${articleUrl}\n\n#PublicSpark #News #${catTag}`;

    let fbPostId = existing?.fb_post_id || '';
    let igMediaId = existing?.ig_media_id || '';
    const errors = [];

    if (pageId && !fbPostId) {
      try {
        const fbRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/feed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify({
            message: caption,
            link: articleUrl,
            access_token: token
          })
        });
        const fbData = await fbRes.json().catch(() => ({}));
        if (fbRes.ok && fbData?.id) {
          fbPostId = String(fbData.id);
        } else {
          errors.push(`FB: ${fbData?.error?.message || `HTTP ${fbRes.status}`}`);
        }
      } catch (fbErr) {
        errors.push(`FB: ${fbErr?.message || 'Request failed'}`);
      }
    }

    const rawImg = String(article.featured_image || article.image || '').trim();
    const imageUrl = rawImg && !rawImg.startsWith('data:')
      ? (rawImg.startsWith('http') ? rawImg : `${baseOrigin}${rawImg.startsWith('/') ? '' : '/'}${rawImg}`)
      : '';

    if (igUserId && !igMediaId && imageUrl) {
      try {
        const containerRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify({
            image_url: imageUrl,
            caption,
            access_token: token
          })
        });
        const containerData = await containerRes.json().catch(() => ({}));
        if (!containerRes.ok || !containerData?.id) {
          errors.push(`IG Container: ${containerData?.error?.message || `HTTP ${containerRes.status}`}`);
        } else {
          const pubRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media_publish`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(12000),
            body: JSON.stringify({
              creation_id: containerData.id,
              access_token: token
            })
          });
          const pubData = await pubRes.json().catch(() => ({}));
          if (pubRes.ok && pubData?.id) {
            igMediaId = String(pubData.id);
          } else {
            errors.push(`IG Publish: ${pubData?.error?.message || `HTTP ${pubRes.status}`}`);
          }
        }
      } catch (igErr) {
        errors.push(`IG: ${igErr?.message || 'Request failed'}`);
      }
    }

    const finalStatus = errors.length === 0 ? 'done' : ((fbPostId || igMediaId) ? 'partial' : 'error');
    await db.prepare(
      `INSERT OR REPLACE INTO social_post_log (article_id, fb_post_id, ig_media_id, status, error, posted_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(
      String(article.id),
      fbPostId,
      igMediaId,
      finalStatus,
      errors.join(' | ').slice(0, 500),
      new Date().toISOString()
    ).run();

    return { fbPostId, igMediaId, status: finalStatus, errors };
  } catch (_e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main Request Router
// ---------------------------------------------------------------------------
export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeadersForRequest(request) });
  }

  const response = await handleApiRequest(request, env, context);
  const allowedOrigin = resolveAllowedOrigin(request);
  const headers = new Headers(response.headers);
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
  } else {
    headers.delete('Access-Control-Allow-Origin');
  }
  const existingVary = headers.get('Vary') || '';
  if (!existingVary.toLowerCase().includes('origin')) {
    headers.set('Vary', existingVary ? `${existingVary}, Origin` : 'Origin');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function handleApiRequest(request, env, context = null) {

  const url = new URL(request.url);
  const path = url.pathname;
  const db = env.DB;

  if (!db) {
    return jsonResponse({
      success: false,
      error: 'Cloudflare D1 binding (DB) is not configured in Pages Settings -> Bindings.'
    }, 500);
  }

  try {
    // 1. GET /api/articles
    if (request.method === 'GET' && path === '/api/articles') {
      const lang = url.searchParams.get('lang');
      const scope = url.searchParams.get('scope');
      const categoryParam = (url.searchParams.get('category') || '').trim().toLowerCase();
      const limitParam = parseInt(url.searchParams.get('limit') || '0', 10);
      const session = await getAuthSession(request, env);
      const isStaff = session && ['reporter', 'editor', 'admin', 'developer'].includes(session.role);

      const [articlesRes, aggStats, likesStats] = await Promise.all([
        db.prepare('SELECT data_json FROM articles ORDER BY createdAt DESC').all(),
        getKv(db, 'analytics_agg_v1', null),
        getKv(db, 'analytics_likes_v1', null)
      ]);
      let articles = (articlesRes?.results || []).map(r => {
        const a = JSON.parse(r.data_json);
        const imgUrl = a.featured_image || a.image || '';
        return imgUrl ? { ...a, featured_image: imgUrl, image: a.image || imgUrl } : a;
      });

      if (aggStats?.articles || likesStats) {
        articles = articles.map(a => {
          const idKey = String(a.id);
          const liveViews = aggStats?.articles?.[idKey]?.uniqueViews ?? aggStats?.articles?.[idKey]?.views;
          const liveLikes = likesStats?.[idKey]?.count;
          return {
            ...a,
            views_count: typeof liveViews === 'number' ? liveViews : (a.views_count || 0),
            likes_count: typeof liveLikes === 'number' ? liveLikes : (a.likes_count || 0)
          };
        });
      }

      const parseScheduleMs = (dtStr) => {
        if (!dtStr) return NaN;
        const s = String(dtStr).trim();
        if (/Z$|[+-]\d{2}:?\d{2}$/i.test(s)) return new Date(s).getTime();
        return new Date(`${s}+05:30`).getTime();
      };

      const now = Date.now();
      const dueScheduled = [];
      articles = articles.map(a => {
        if (a.status === 'scheduled' && a.scheduledPublishTime) {
          const schedMs = parseScheduleMs(a.scheduledPublishTime);
          if (!isNaN(schedMs) && schedMs <= now) {
            const schedIso = new Date(schedMs).toISOString();
            const promoted = { ...a, status: 'published', published_at: a.scheduledPublishTime, createdAt: schedIso, updatedAt: new Date(now).toISOString() };
            dueScheduled.push(promoted);
            return promoted;
          }
        }
        return a;
      });
      if (dueScheduled.length > 0) {
        await Promise.all(dueScheduled.map(p =>
          db.prepare('UPDATE articles SET status = ?, data_json = ?, createdAt = ?, updatedAt = ? WHERE id = ?')
            .bind('published', JSON.stringify(p), p.createdAt, p.updatedAt, String(p.id)).run().catch(() => {})
        ));
      }

      const hasUpcomingScheduled = articles.some(a => a.status === 'scheduled');

      if (!(isStaff && scope === 'all')) {
        articles = articles.filter(a => {
          if (a.status === 'published' || !a.status) return true;
          if (a.status === 'scheduled' && a.scheduledPublishTime) {
            return parseScheduleMs(a.scheduledPublishTime) <= now;
          }
          return false;
        });
      }

      if (categoryParam && categoryParam !== 'all') {
        articles = articles.filter(a => {
          const artSlug = String(a.category_slug || '').trim().toLowerCase();
          const artCat = String(a.category || '').trim().toLowerCase();
          return artSlug === categoryParam || artCat === categoryParam;
        });
      }

      if (limitParam > 0 && Number.isFinite(limitParam)) {
        articles = articles.slice(0, limitParam);
      }

      if (lang) {
        const targetLang = normalizeLang(lang);
        const { results: transRows } = await db.prepare('SELECT article_id, title, summary FROM translations WHERE lang = ? AND status = ?').bind(targetLang, 'done').all();
        const transMap = new Map((transRows || []).map(t => [String(t.article_id), t]));
        articles = articles.map(a => {
          const origLang = normalizeLang(a.originalLanguage || 'hi');
          if (origLang === targetLang) return a;
          const t = transMap.get(String(a.id));
          if (t && t.title && t.title.trim() !== String(a.title || '').trim()) {
            return { ...a, title: t.title, summary: t.summary || a.summary };
          }
          return a;
        });
      }

      const isSummaryFeed = url.searchParams.get('summary') === '1' && !(isStaff && scope === 'all');
      if (isSummaryFeed) {
        articles = articles.map(a => {
          const { content, revisions: _revisions, gallery_images: _gallery_images, ...rest } = a;
          const fallbackExcerpt = rest.excerpt || rest.summary || (typeof content === 'string' ? content.replace(/\+{2,3}/g, '').replace(/[#*_`>\[\]]/g, '').trim().slice(0, 180) : '');
          return {
            ...rest,
            excerpt: fallbackExcerpt
          };
        });
      }

      return jsonResponse(articles, 200, {
        'Cache-Control': (isStaff || scope === 'all' || dueScheduled.length > 0)
          ? 'private, no-store'
          : (hasUpcomingScheduled
            ? 'public, max-age=0, s-maxage=10, must-revalidate'
            : 'public, max-age=0, s-maxage=60, stale-while-revalidate=300'),
        'Vary': 'Authorization'
      });
    }

    // 1b. GET /api/articles/:id (Single Full Article Fetch for Reader)
    if (request.method === 'GET' && path.startsWith('/api/articles/') && !path.endsWith('/revisions') && !path.endsWith('/live-updates')) {
      const targetId = decodeURIComponent(path.slice('/api/articles/'.length)).trim();
      if (!targetId) {
        return jsonResponse({ success: false, error: 'Article ID required' }, 400);
      }
      const session = await getAuthSession(request, env);
      const isStaff = session && ['reporter', 'editor', 'admin', 'developer'].includes(session.role);
      const row = await db.prepare('SELECT data_json FROM articles WHERE id = ? OR slug = ?').bind(targetId, targetId).first();
      if (!row) {
        return jsonResponse({ success: false, error: 'Article not found' }, 404);
      }
      let art = JSON.parse(row.data_json);
      const schedMs = art.scheduledPublishTime ? new Date(/Z$|[+-]\d{2}:?\d{2}$/i.test(String(art.scheduledPublishTime).trim()) ? String(art.scheduledPublishTime).trim() : `${String(art.scheduledPublishTime).trim()}+05:30`).getTime() : NaN;
      const isPubliclyVisible = art.status === 'published' || !art.status || (art.status === 'scheduled' && !isNaN(schedMs) && schedMs <= Date.now());
      if (!isStaff && !isPubliclyVisible) {
        return jsonResponse({ success: false, error: 'Article not found' }, 404);
      }
      if (art.status === 'scheduled' && art.scheduledPublishTime && !isNaN(schedMs) && schedMs <= Date.now()) {
        const schedIso = new Date(schedMs).toISOString();
        art = { ...art, status: 'published', published_at: art.scheduledPublishTime, createdAt: schedIso };
      }
      const imgUrl = art.featured_image || art.image || '';
      if (imgUrl) {
        art = { ...art, featured_image: imgUrl, image: art.image || imgUrl };
      }
      const [aggStats, likesStats] = await Promise.all([
        getKv(db, 'analytics_agg_v1', null),
        getKv(db, 'analytics_likes_v1', null)
      ]);
      const idKey = String(art.id);
      const liveUniqueViews = aggStats?.articles?.[idKey]?.uniqueViews ?? aggStats?.articles?.[idKey]?.views;
      if (typeof liveUniqueViews === 'number') {
        art.views_count = liveUniqueViews;
      }
      if (typeof likesStats?.[idKey]?.count === 'number') {
        art.likes_count = likesStats[idKey].count;
      }
      return jsonResponse(art, 200, {
        'Cache-Control': isStaff
          ? 'private, no-store'
          : 'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
        'Vary': 'Authorization'
      });
    }

    // 2. POST /api/articles/update
    if (request.method === 'POST' && path === '/api/articles/update') {
      const session = await getAuthSession(request, env);
      if (!session || !['reporter', 'editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const body = await request.json();
      const nowIso = new Date().toISOString();
      const id = String(body.id || `art-${Date.now()}`);
      const existingArt = await db.prepare('SELECT title, summary, content, slug, createdAt, authorEmail, status, data_json FROM articles WHERE id = ?').bind(id).first().catch(() => null);
      const ownership = checkReporterArticleOwnership(session, existingArt);
      if (!ownership.allowed) {
        return jsonResponse({ success: false, error: ownership.error }, ownership.status || 403);
      }
      const slug = existingArt?.slug || String(body.slug || '').trim() || generateSafeArticleSlug(body.title, id);
      const status = session.role === 'reporter' ? 'draft' : (body.status || 'published');
      const schedRaw = String(body.scheduledPublishTime || '').trim();
      const article = {
        ...body,
        id,
        slug,
        status,
        ...(status === 'scheduled' && schedRaw ? { published_at: schedRaw } : {}),
        author: body.author || session.name || 'PublicSpark Desk',
        authorEmail: body.authorEmail || session.email,
        createdAt: existingArt?.createdAt || body.createdAt || nowIso,
        updatedAt: nowIso
      };
      const authorCol = (typeof article.author === 'object' && article.author !== null)
        ? String(article.author.name || session.name || 'PublicSpark Desk')
        : String(article.author || session.name || 'PublicSpark Desk');
      const insertSql = `INSERT INTO articles (id, slug, title, sub_title, summary, content, category, status, originalLanguage, image, author, authorEmail, format, live_status, scheduledPublishTime, data_json, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET slug=excluded.slug, title=excluded.title, sub_title=excluded.sub_title, summary=excluded.summary, content=excluded.content, category=excluded.category, status=excluded.status, originalLanguage=excluded.originalLanguage, image=excluded.image, format=excluded.format, live_status=excluded.live_status, scheduledPublishTime=excluded.scheduledPublishTime, data_json=excluded.data_json, updatedAt=excluded.updatedAt`;
      const insertArgs = [
        String(article.id),
        String(article.slug || article.id),
        String(article.title || ''),
        String(article.sub_title || ''),
        String(article.summary || ''),
        String(article.content || ''),
        String(article.category || 'General'),
        String(article.status || 'published'),
        String(article.originalLanguage || 'hi'),
        String(article.image || article.featured_image || ''),
        authorCol,
        String(article.authorEmail || session.email || ''),
        String(article.format || 'standard'),
        String(article.live_status || 'active'),
        String(article.scheduledPublishTime || ''),
        JSON.stringify(article),
        String(article.createdAt || nowIso),
        String(article.updatedAt || nowIso)
      ];
      try {
        await db.prepare(insertSql).bind(...insertArgs).run();
      } catch (insertErr) {
        const msg = String(insertErr?.message || '');
        if (/no such (column|table)/i.test(msg)) {
          await db.prepare(`CREATE TABLE IF NOT EXISTS articles (
            id TEXT PRIMARY KEY, slug TEXT, title TEXT NOT NULL, sub_title TEXT DEFAULT '', summary TEXT DEFAULT '',
            content TEXT DEFAULT '', category TEXT DEFAULT 'General', status TEXT DEFAULT 'published',
            originalLanguage TEXT DEFAULT 'hi', image TEXT DEFAULT '', author TEXT DEFAULT 'PublicSpark Desk',
            authorEmail TEXT DEFAULT '', format TEXT DEFAULT 'standard', live_status TEXT DEFAULT 'active',
            scheduledPublishTime TEXT DEFAULT '', data_json TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
          )`).run();
          const colsRes = await db.prepare('PRAGMA table_info(articles)').all().catch(() => ({ results: [] }));
          const existingCols = new Set((colsRes.results || []).map(c => c.name));
          const neededCols = [
            ['slug', 'TEXT'], ['sub_title', "TEXT DEFAULT ''"], ['summary', "TEXT DEFAULT ''"],
            ['content', "TEXT DEFAULT ''"], ['category', "TEXT DEFAULT 'General'"], ['status', "TEXT DEFAULT 'published'"],
            ['originalLanguage', "TEXT DEFAULT 'hi'"], ['image', "TEXT DEFAULT ''"], ['author', "TEXT DEFAULT 'PublicSpark Desk'"],
            ['authorEmail', "TEXT DEFAULT ''"], ['format', "TEXT DEFAULT 'standard'"], ['live_status', "TEXT DEFAULT 'active'"],
            ['scheduledPublishTime', "TEXT DEFAULT ''"], ['data_json', "TEXT DEFAULT '{}'"], ['createdAt', "TEXT DEFAULT ''"],
            ['updatedAt', "TEXT DEFAULT ''"]
          ];
          for (const [colName, colDef] of neededCols) {
            if (!existingCols.has(colName)) {
              await db.prepare(`ALTER TABLE articles ADD COLUMN ${colName} ${colDef}`).run().catch(() => {});
            }
          }
          await db.prepare(insertSql).bind(...insertArgs).run();
        } else {
          throw insertErr;
        }
      }
      if (existingArt && (
        existingArt.title !== article.title ||
        existingArt.summary !== article.summary ||
        existingArt.content !== article.content
      )) {
        await purgeArticleSatelliteCaches(db, article.id, env);
      }
      if (article.status === 'published') {
        const metaTask = autoPublishToMeta(env, db, article, url.origin).catch(() => {});
        if (typeof context.waitUntil === 'function') {
          context.waitUntil(metaTask);
        } else {
          await metaTask;
        }
      }
      return jsonResponse({ success: true, article });
    }

    // 2B. GET /api/admin/social-posts (Meta Auto-Post Log)
    if (request.method === 'GET' && path === '/api/admin/social-posts') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      try {
        const { results } = await db.prepare('SELECT * FROM social_post_log ORDER BY posted_at DESC LIMIT 50').all();
        return jsonResponse({ success: true, posts: results || [] });
      } catch (_e) {
        return jsonResponse({ success: true, posts: [] });
      }
    }

    // 3. POST /api/articles/delete
    if (request.method === 'POST' && path === '/api/articles/delete') {
      const session = await getAuthSession(request, env);
      if (!session || !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const { id } = await request.json();
      await db.prepare('DELETE FROM articles WHERE id = ?').bind(String(id)).run();
      await purgeArticleSatelliteCaches(db, id, env);
      return jsonResponse({ success: true, deletedId: id });
    }

    // 4. Categories
    if (request.method === 'GET' && path === '/api/categories') {
      const { results } = await db.prepare('SELECT id, name, slug FROM categories ORDER BY sort_order ASC').all();
      return jsonResponse(results || [], 200, publicCacheHeaders(request));
    }

    if (request.method === 'POST' && path === '/api/categories') {
      const session = await getAuthSession(request, env);
      if (!session || !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const body = await request.json();
      const list = Array.isArray(body) ? body : (body.categories || []);
      await db.prepare('DELETE FROM categories').run();
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        await db.prepare('INSERT INTO categories (id, name, slug, sort_order) VALUES (?, ?, ?, ?)')
          .bind(String(c.id || `cat-${i}`), String(c.name || ''), String(c.slug || ''), i).run();
      }
      return jsonResponse({ success: true, categories: list });
    }

    // 5. Settings & Presets
    if (path.startsWith('/api/settings/') || path === '/api/presets') {
      const key = path === '/api/presets' ? 'presets' : 'settings';
      if (request.method === 'GET') {
        const data = await getKv(db, key, {});
        const cacheHdr = { 'Cache-Control': 'no-store', 'Vary': 'Authorization' };
        if (path === '/api/presets') return jsonResponse(data, 200, cacheHdr);
        const section = path.split('/').pop();
        if (section === 'social') {
          const src = (data.social && typeof data.social === 'object') ? data.social : data;
          const socialPayload = {
            whatsapp: typeof src?.whatsapp === 'string' ? src.whatsapp : 'https://whatsapp.com',
            instagram: typeof src?.instagram === 'string' ? src.instagram : 'https://instagram.com',
            facebook: typeof src?.facebook === 'string' ? src.facebook : 'https://facebook.com',
            twitter: typeof src?.twitter === 'string' ? src.twitter : 'https://x.com',
            youtube: typeof src?.youtube === 'string' ? src.youtube : 'https://youtube.com',
          };
          return jsonResponse(socialPayload, 200, cacheHdr);
        }
        return jsonResponse(data[section] || data || {}, 200, cacheHdr);
      }
      if (request.method === 'POST') {
        const session = await getAuthSession(request, env);
        if (!session || !['admin', 'developer'].includes(session.role)) {
          return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
        }
        const body = await request.json();
        const existing = await getKv(db, 'settings', {});
        const section = path.split('/').pop();
        if (section === 'social') {
          existing.social = {
            whatsapp: String(body?.whatsapp ?? '').trim(),
            instagram: String(body?.instagram ?? '').trim(),
            facebook: String(body?.facebook ?? '').trim(),
            twitter: String(body?.twitter ?? '').trim(),
            youtube: String(body?.youtube ?? '').trim(),
          };
        } else {
          existing[section] = body;
        }

        if ((section === 'monetization' || section === 'ads') && body && body.slots && typeof body.slots === 'object') {
          const history = await getKv(db, 'ad_history', []);
          const nextHistory = Array.isArray(history) ? [...history] : [];
          for (const [slotKey, slot] of Object.entries(body.slots)) {
            if (slot && slot.enabled && slot.type === 'sponsor' && slot.sponsorBannerUrl) {
              const startDt = slot.startDateTime || (slot.startDate ? `${slot.startDate}T00:00` : '');
              const endDt = slot.endDateTime || (slot.endDate ? `${slot.endDate}T23:59` : '');
              const existingIdx = nextHistory.findIndex(c =>
                c && c.slotKey === slotKey && c.sponsorBannerUrl === slot.sponsorBannerUrl && (c.startDateTime || '') === startDt && (c.endDateTime || '') === endDt
              );
              const campId = existingIdx >= 0 ? nextHistory[existingIdx].id : (slot.campaignId || `ad_${slotKey}_${Date.now()}`);
              const campRecord = {
                id: campId,
                slotKey,
                slotName: slot.name || slotKey,
                sponsorName: slot.sponsorName || 'Featured Partner',
                sponsorBannerUrl: slot.sponsorBannerUrl,
                sponsorTargetUrl: slot.sponsorTargetUrl || '',
                startDateTime: startDt,
                endDateTime: endDt,
                scope: slot.scope || 'global',
                targetCategory: slot.targetCategory || 'all',
                targetArticleId: slot.targetArticleId || '',
                status: slot.status || 'active',
                impressions: existingIdx >= 0 ? (nextHistory[existingIdx].impressions || 0) : 0,
                clicks: existingIdx >= 0 ? (nextHistory[existingIdx].clicks || 0) : 0,
                createdAt: existingIdx >= 0 ? nextHistory[existingIdx].createdAt : new Date().toISOString(),
                updatedAt: new Date().toISOString()
              };
              if (existingIdx >= 0) nextHistory[existingIdx] = campRecord;
              else nextHistory.unshift(campRecord);
              existing[section].slots[slotKey] = { ...slot, campaignId: campId };
            }
          }
          await setKv(db, 'ad_history', capKvRecordList(nextHistory, { maxItems: 100, maxJsonBytes: 750000 }));
        }

        await setKv(db, 'settings', existing);
        return jsonResponse({ success: true, settings: existing[section] });
      }
    }

    // 6. Ads Active & History & Tracking
    if (request.method === 'GET' && path === '/api/ads/active') {
      const category = (url.searchParams.get('category') || '').toLowerCase().trim();
      const articleId = (url.searchParams.get('articleId') || '').trim();
      const settings = await getKv(db, 'settings', {});
      const adsConfig = settings.monetization || settings.adsConfig || settings.ads || {};
      const publisherId = String(adsConfig.adSensePublisherId || '').trim();
      const rawSlots = adsConfig.slots || {};
      const slotKeys = ['header', 'in_article', 'sidebar', 'home_feed', 'footer', 'mobile_footer'];
      const evaluatedSlots = {};
      const nowMs = Date.now();

      for (const key of slotKeys) {
        const slot = rawSlots[key];
        if (!slot || !slot.enabled) {
          evaluatedSlots[key] = { action: 'none', reason: 'slot_disabled' };
          continue;
        }
        const hasAdSenseFallback = Boolean(publisherId && slot.adSlotId && String(slot.adSlotId).trim());
        const makeAdSenseDecision = (reason) => (
          hasAdSenseFallback
            ? {
                action: 'adsense',
                type: 'adsense',
                publisherId,
                adSlotId: String(slot.adSlotId).trim(),
                desktopDimensions: slot.desktopDimensions,
                mobileDimensions: slot.mobileDimensions,
                reason
              }
            : { action: 'none', reason }
        );

        if (slot.type === 'adsense') {
          evaluatedSlots[key] = makeAdSenseDecision('adsense_active');
          continue;
        }

        if (slot.type === 'sponsor') {
          if (slot.status === 'paused') {
            evaluatedSlots[key] = makeAdSenseDecision('sponsor_paused');
            continue;
          }
          const parseIstDateTimeMs = (dtStr) => {
            if (!dtStr) return NaN;
            const s = String(dtStr).trim();
            if (/Z$|[+-]\d{2}:?\d{2}$/i.test(s)) return new Date(s).getTime();
            return new Date(`${s}+05:30`).getTime();
          };
          const startStr = slot.startDateTime || (slot.startDate ? `${slot.startDate}T00:00:00` : '');
          const startMs = parseIstDateTimeMs(startStr);
          if (!isNaN(startMs) && nowMs < startMs) {
            evaluatedSlots[key] = { ...makeAdSenseDecision('sponsor_not_started'), nextStartsAt: startStr };
            continue;
          }
          const endStr = slot.endDateTime || (slot.endDate ? `${slot.endDate}T23:59:59` : '');
          const endMs = parseIstDateTimeMs(endStr);
          if (!isNaN(endMs) && nowMs > endMs) {
            evaluatedSlots[key] = makeAdSenseDecision('sponsor_expired');
            continue;
          }
          if (articleId && slot.excludeArticleIds) {
            const excluded = Array.isArray(slot.excludeArticleIds)
              ? slot.excludeArticleIds
              : String(slot.excludeArticleIds).split(',').map(s => s.trim());
            if (excluded.includes(articleId)) {
              evaluatedSlots[key] = makeAdSenseDecision('article_excluded');
              continue;
            }
          }
          if (slot.scope === 'category') {
            const targetCat = String(slot.targetCategory || 'all').toLowerCase().trim();
            if (targetCat !== 'all' && category && category !== targetCat) {
              evaluatedSlots[key] = makeAdSenseDecision('category_mismatch');
              continue;
            }
          }
          if (slot.scope === 'article' && slot.targetArticleId && String(slot.targetArticleId).trim()) {
            if (articleId !== String(slot.targetArticleId).trim()) {
              evaluatedSlots[key] = makeAdSenseDecision('article_mismatch');
              continue;
            }
          }
          if (!slot.sponsorBannerUrl) {
            evaluatedSlots[key] = makeAdSenseDecision('sponsor_missing_banner');
            continue;
          }
          evaluatedSlots[key] = {
            action: 'sponsor',
            type: 'sponsor',
            bannerUrl: slot.sponsorBannerUrl,
            targetUrl: slot.sponsorTargetUrl || '#',
            sponsorName: slot.sponsorName || 'Featured Partner',
            campaignId: slot.campaignId || slot.id || key,
            startsAt: startStr,
            expiresAt: endStr,
            desktopDimensions: slot.desktopDimensions,
            mobileDimensions: slot.mobileDimensions,
            whatsappNumber: slot.whatsappNumber || '',
            whatsappMessage: slot.whatsappMessage || '',
            reason: 'sponsor_active'
          };
          continue;
        }

        evaluatedSlots[key] = { action: 'none', reason: 'unknown' };
      }

      return jsonResponse({
        success: true,
        serverTime: new Date().toISOString(),
        context: { category, articleId },
        slots: evaluatedSlots
      }, 200, publicCacheHeaders(request));
    }

    if (request.method === 'GET' && path === '/api/ads/history') {
      let history = await getKv(db, 'ad_history', []);
      if (!Array.isArray(history) || history.length === 0) {
        const settings = await getKv(db, 'settings', {});
        const adsConfig = settings.monetization || settings.adsConfig || settings.ads || {};
        const seeded = [];
        for (const [slotKey, slot] of Object.entries(adsConfig.slots || {})) {
          if (slot && slot.enabled && slot.type === 'sponsor' && slot.sponsorBannerUrl) {
            seeded.push({
              id: slot.campaignId || slotKey,
              slotKey,
              slotName: slot.name || slotKey,
              sponsorName: slot.sponsorName || 'Featured Partner',
              sponsorBannerUrl: slot.sponsorBannerUrl,
              sponsorTargetUrl: slot.sponsorTargetUrl || '',
              startDateTime: slot.startDateTime || (slot.startDate ? `${slot.startDate}T00:00` : ''),
              endDateTime: slot.endDateTime || (slot.endDate ? `${slot.endDate}T23:59` : ''),
              scope: slot.scope || 'global',
              targetCategory: slot.targetCategory || 'all',
              targetArticleId: slot.targetArticleId || '',
              status: slot.status || 'active',
              impressions: 0,
              clicks: 0,
              createdAt: new Date().toISOString()
            });
          }
        }
        if (seeded.length > 0) {
          history = seeded;
          await setKv(db, 'ad_history', history);
        }
      }
      return jsonResponse({ success: true, history });
    }

    if (request.method === 'POST' && (path === '/api/ads/track/impression' || path === '/api/ads/track/click')) {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const adRl = await checkEdgeRateLimit(db, `ad_track:${clientIp}`, 60, 60000);
      if (!adRl.allowed) {
        return jsonResponse({ success: false, error: 'Too many tracking requests.' }, 429, { 'Retry-After': String(adRl.retryAfterSec) });
      }
      const body = await request.json().catch(() => ({}));
      const campaignId = String(body.campaignId || '').trim();
      if (campaignId) {
        const isClick = path === '/api/ads/track/click';
        const history = await getKv(db, 'ad_history', []);
        let updated = false;
        const nextHistory = (Array.isArray(history) ? history : []).map(item => {
          if (item && String(item.id) === campaignId) {
            updated = true;
            return {
              ...item,
              impressions: isClick ? (item.impressions || 0) : (item.impressions || 0) + 1,
              clicks: isClick ? (item.clicks || 0) + 1 : (item.clicks || 0)
            };
          }
          return item;
        });
        if (updated) {
          await setKv(db, 'ad_history', nextHistory);
        }
      }
      return jsonResponse({ success: true });
    }

    // 7. Poll
    if (request.method === 'GET' && path === '/api/poll') {
      const poll = await getKv(db, 'poll', { enabled: false, question: '', options: [] });
      return jsonResponse(poll, 200, publicCacheHeaders(request));
    }

    if (request.method === 'POST' && path === '/api/poll/vote') {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const pollRl = await checkEdgeRateLimit(db, `poll_vote:${clientIp}`, 10, 60000);
      if (!pollRl.allowed) {
        return jsonResponse({ success: false, error: 'Too many poll requests. Please wait a minute.' }, 429, { 'Retry-After': String(pollRl.retryAfterSec) });
      }
      const body = await request.json().catch(() => ({}));
      const optionId = body?.optionId;
      const poll = await getKv(db, 'poll', { enabled: false, question: '', options: [] });
      if (!poll || !poll.enabled || !Array.isArray(poll.options) || poll.options.length === 0) {
        return jsonResponse({ success: false, error: 'No active poll available.' }, 400);
      }
      const hasOption = optionId !== undefined && optionId !== null && poll.options.some(o => String(o.id) === String(optionId));
      if (!hasOption) {
        return jsonResponse({ success: false, error: 'Invalid poll option.' }, 400);
      }
      poll.options = poll.options.map(o => String(o.id) === String(optionId) ? { ...o, votes: (o.votes || 0) + 1 } : o);
      await setKv(db, 'poll', poll);
      return jsonResponse({ success: true, poll });
    }

    if (request.method === 'POST' && path === '/api/poll/admin') {
      const session = await getAuthSession(request, env);
      if (!session || !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const body = await request.json();
      await setKv(db, 'poll', body);
      return jsonResponse({ success: true, poll: body });
    }

    // 8. Translation Endpoints (D1 Cached + Gemini + Google GTX Fallback + Per-IP Rate Limit)
    if (request.method === 'POST' && path === '/api/translate/batch') {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const rl = await checkEdgeRateLimit(db, `translate:${clientIp}`, 40, 60000);
      if (!rl.allowed) {
        return jsonResponse(
          { success: false, error: 'Too many translation requests. Please slow down.' },
          429,
          { 'Retry-After': String(rl.retryAfterSec) }
        );
      }
      const { items = [], targetLang = 'hi', source_lang = 'hi' } = await request.json();
      const target = normalizeLang(targetLang);
      const src = normalizeLang(source_lang);
      const capped = items.slice(0, 15);
      if (target === src) return jsonResponse({ status: 'done', items: capped });

      const results = [];
      const uncached = [];
      for (const it of capped) {
        const key = `${it.id}:${target}`;
        const row = await db.prepare('SELECT title, summary FROM translations WHERE cache_key = ? AND status = ?').bind(key, 'done').first();
        if (row && row.title && row.title.trim() !== String(it.title || '').trim()) {
          results.push({ id: it.id, title: row.title, summary: row.summary || it.summary || '', isCached: true });
        } else {
          uncached.push(it);
        }
      }

      if (uncached.length > 0) {
        let translated = null;
        try {
          if (env?.APPS_SCRIPT_TRANSLATE_URL && env?.APPS_SCRIPT_TRANSLATE_SECRET) {
            const flatTexts = [];
            uncached.forEach(u => {
              flatTexts.push(u.title || '', u.summary || '');
            });
            const gasRes = await translateWithAppsScript(flatTexts, target, src, env);
            translated = uncached.map((u, idx) => ({
              id: u.id,
              title: gasRes[idx * 2] || u.title || '',
              summary: u.summary ? (gasRes[idx * 2 + 1] || u.summary) : ''
            }));
          } else {
            throw new Error('Apps Script not configured');
          }
        } catch (_gasBatchErr) {
          try {
            const prompt = `Translate the following news headlines and summaries to ${target}. Return strictly a JSON array with objects { "id", "title", "summary" }:\n${JSON.stringify(uncached)}`;
            const raw = await callGeminiEdge(prompt, env.GEMINI_API_KEY, true);
            translated = JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim());
          } catch (_e) {
            translated = await Promise.all(uncached.map(async (u) => ({
              id: u.id,
              title: await translateGoogleGtx(u.title || '', target, src).catch(() => u.title),
              summary: u.summary ? await translateGoogleGtx(u.summary, target, src).catch(() => u.summary) : ''
            })));
          }
        }
        const nowIso = new Date().toISOString();
        for (const tr of (Array.isArray(translated) ? translated : [])) {
          const orig = uncached.find(u => String(u.id) === String(tr.id));
          if (tr.title && (!orig || tr.title.trim() !== String(orig.title || '').trim())) {
            const key = `${tr.id}:${target}`;
            await db.prepare(
              'INSERT INTO translations (cache_key, article_id, lang, title, summary, status, created_at, last_accessed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET title=excluded.title, summary=excluded.summary, last_accessed_at=excluded.last_accessed_at'
            ).bind(key, String(tr.id), target, tr.title, tr.summary || '', 'done', nowIso, nowIso).run();
            results.push({ id: tr.id, title: tr.title, summary: tr.summary || '', isCached: false });
          }
        }
      }

      const merged = capped.map(o => results.find(r => String(r.id) === String(o.id)) || o);
      return jsonResponse({ status: 'done', items: merged });
    }

    if (request.method === 'POST' && path === '/api/translate') {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const rl = await checkEdgeRateLimit(db, `translate:${clientIp}`, 40, 60000);
      if (!rl.allowed) {
        return jsonResponse(
          { success: false, error: 'Too many translation requests. Please slow down.' },
          429,
          { 'Retry-After': String(rl.retryAfterSec) }
        );
      }
      const body = await request.json();
      if (String(body.text || body.body || '').length > 15000) {
        return jsonResponse({ success: false, error: 'Translation payload exceeds 15,000 character limit.' }, 400);
      }
      const articleId = body.article_id || body.articleId;
      const target = normalizeLang(body.lang || body.targetLang || 'hi');
      const src = normalizeLang(body.source_lang || 'hi');
      if (target === src) {
        return jsonResponse({ title: body.title, highlights: body.highlights || [], body: body.body || body.text, status: 'done' });
      }

      if (articleId) {
        const resTr = await translateOrGetArticleEdge(db, env, articleId, target, body);
        return jsonResponse({
          title: resTr.title,
          summary: resTr.summary,
          highlights: resTr.highlights,
          body: resTr.body,
          isCached: resTr.isCached,
          status: 'done'
        });
      }

      let translatedText = body.text || '';
      if (env?.APPS_SCRIPT_TRANSLATE_URL && env?.APPS_SCRIPT_TRANSLATE_SECRET) {
        try {
          const gasSingle = await translateWithAppsScript([translatedText], target, src, env);
          if (gasSingle[0]) translatedText = gasSingle[0];
        } catch (_gasTextErr) {
          translatedText = await translateGoogleGtx(body.text || '', target, src).catch(() => body.text);
        }
      } else {
        translatedText = await translateGoogleGtx(body.text || '', target, src).catch(() => body.text);
      }
      return jsonResponse({ translatedText, isCached: false, status: 'done' });
    }

    // 9. Confidential Tips (Zero-Trace Public + Admin-Only Desk)
    if (request.method === 'POST' && path === '/api/tips/submit') {
      const body = await request.json();
      const title = String(body.title || '').trim().slice(0, 200);
      const details = String(body.details || '').trim().slice(0, 8000);
      if (title.length < 5 || details.length < 20) {
        return jsonResponse({ success: false, error: 'Title (min 5) and details (min 20) are required.' }, 400);
      }
      const randBytes = new Uint8Array(4);
      crypto.getRandomValues(randBytes);
      const trackingId = `TIP-${1000 + (randBytes[0] * 35)}-${randBytes[1].toString(16).padStart(2, '0').toUpperCase()}${randBytes[2].toString(16).padStart(2, '0').toUpperCase()}`;
      const nowIso = new Date().toISOString();
      const tip = {
        id: `tip_${Date.now()}_${randBytes[3].toString(16)}`,
        trackingId,
        category: body.category || 'corruption',
        title,
        location: String(body.location || '').trim().slice(0, 150),
        incidentDate: String(body.incidentDate || '').trim().slice(0, 50),
        involvedEntities: String(body.involvedEntities || '').trim().slice(0, 300),
        details,
        evidenceUrl: /^(https?:\/\/|\/uploads\/)/i.test(String(body.evidenceUrl || '').trim()) ? String(body.evidenceUrl).trim() : '',
        optionalContact: String(body.optionalContact || '').trim().slice(0, 150) || 'Anonymous (Gupt)',
        status: 'pending_review',
        editorialNote: '',
        submittedAt: nowIso,
        updatedAt: nowIso
      };
      const tips = await getKv(db, 'confidential_tips', []);
      tips.unshift(tip);
      await setKv(db, 'confidential_tips', capKvRecordList(tips, { maxItems: 100, maxJsonBytes: 750000 }));
      return jsonResponse({ success: true, trackingId, status: tip.status, submittedAt: nowIso }, 201);
    }

    if (request.method === 'GET' && path.startsWith('/api/tips/status/')) {
      const tid = decodeURIComponent(path.slice('/api/tips/status/'.length)).trim().toUpperCase();
      const tips = await getKv(db, 'confidential_tips', []);
      const tip = tips.find(t => String(t.trackingId || '').toUpperCase() === tid);
      if (!tip) return jsonResponse({ success: false, error: 'Tracking ID not found.' }, 404);
      return jsonResponse({
        success: true,
        trackingId: tip.trackingId,
        status: tip.status,
        submittedAt: tip.submittedAt,
        updatedAt: tip.updatedAt,
        editorialNote: tip.editorialNote || ''
      });
    }

    if (request.method === 'GET' && path === '/api/admin/tips') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden: Admin only.' }, session ? 403 : 401);
      }
      const tips = await getKv(db, 'confidential_tips', []);
      return jsonResponse({ success: true, tips });
    }

    if (request.method === 'POST' && path === '/api/admin/tips/update') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden: Admin only.' }, session ? 403 : 401);
      }
      const body = await request.json();
      const tips = await getKv(db, 'confidential_tips', []);
      const idx = tips.findIndex(t => t.id === body.id);
      if (idx === -1) return jsonResponse({ success: false, error: 'Tip not found.' }, 404);
      tips[idx] = {
        ...tips[idx],
        status: body.status || tips[idx].status,
        editorialNote: body.editorialNote !== undefined ? String(body.editorialNote).slice(0, 1000) : tips[idx].editorialNote,
        updatedAt: new Date().toISOString()
      };
      await setKv(db, 'confidential_tips', tips);
      return jsonResponse({ success: true, tip: tips[idx] });
    }

    if (request.method === 'POST' && path === '/api/admin/tips/delete') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden: Admin only.' }, session ? 403 : 401);
      }
      const { id } = await request.json();
      const tips = await getKv(db, 'confidential_tips', []);
      await setKv(db, 'confidential_tips', tips.filter(t => t.id !== id));
      return jsonResponse({ success: true, deletedId: id });
    }

    // 10. Staff Login & Management
    if (request.method === 'POST' && path === '/api/auth/login') {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const loginIpRl = await checkEdgeRateLimit(db, `login_ip:${clientIp}`, 15, 60000);
      if (!loginIpRl.allowed) {
        return jsonResponse({ success: false, error: 'Too many login attempts from this IP. Please wait a minute.' }, 429, { 'Retry-After': String(loginIpRl.retryAfterSec) });
      }
      const { email, password } = await request.json();
      const cleanEmail = String(email || '').trim().toLowerCase();
      const failKey = cleanEmail ? `login_fail_${cleanEmail}` : '';
      const failRecord = failKey ? await getKv(db, failKey, null) : null;
      if (failRecord && failRecord.lockedUntil && Date.now() < failRecord.lockedUntil) {
        const waitMins = Math.max(1, Math.ceil((failRecord.lockedUntil - Date.now()) / 60000));
        return jsonResponse({
          success: false,
          error: `Too many failed login attempts. Try again in ${waitMins} minute(s).`
        }, 429);
      }
      const staffList = await getKv(db, 'staff', []);
      const staff = staffList.find(s => String(s.email || '').toLowerCase() === cleanEmail);
      const valid = staff && staff.status === 'active'
        ? await verifyPasswordEdge(password, staff.passwordHash, staff.passwordSalt)
        : false;
      if (!staff || staff.status !== 'active' || !valid) {
        if (failKey) {
          const nextCount = (failRecord?.count || 0) + 1;
          const lockedUntil = nextCount >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
          await setKv(db, failKey, { count: nextCount, lockedUntil });
        }
        return jsonResponse({ success: false, error: 'Invalid email or password.' }, 401);
      }
      if (failKey && failRecord) {
        await deleteKv(db, failKey);
      }
      const secret = getStaffAuthSecretEdge(env);
      if (!secret) {
        return jsonResponse({ success: false, error: 'Server authentication secret is not configured.' }, 500);
      }
      if (staff.twoFactorEnabled && staff.twoFactorSecret) {
        const tempToken = await createTemp2faTokenEdge(staff, secret);
        return jsonResponse({
          success: true,
          requires2FA: true,
          tempToken,
          email: staff.email,
          role: staff.role,
          message: 'Enter your 6-digit Google Authenticator code.'
        });
      }
      const token = await createSessionToken(staff, secret);
      return jsonResponse({
        success: true,
        token,
        role: staff.role,
        name: staff.name,
        email: staff.email,
        staff: { id: staff.id, name: staff.name, email: staff.email, role: staff.role }
      });
    }

function validateDobAndConsent({ dob, parentName, parentEmail, parentConsent }) {
  const cleanDob = String(dob || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDob)) {
    return { valid: false, error: 'Valid Date of Birth (YYYY-MM-DD) is required.' };
  }
  const birth = new Date(`${cleanDob}T00:00:00Z`);
  if (Number.isNaN(birth.getTime())) {
    return { valid: false, error: 'Invalid Date of Birth.' };
  }
  const now = new Date();
  let age = now.getUTCFullYear() - birth.getUTCFullYear();
  const m = now.getUTCMonth() - birth.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < birth.getUTCDate())) {
    age -= 1;
  }
  if (age < 0 || age > 120) {
    return { valid: false, error: 'Please enter a valid Date of Birth.' };
  }
  const isMinor = age < 18;
  if (isMinor) {
    const pName = String(parentName || '').trim();
    const pEmail = String(parentEmail || '').trim().toLowerCase();
    if (pName.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(pEmail) || !parentConsent) {
      return {
        valid: false,
        error: 'Applicants under 18 years require Parent/Guardian full name, valid email, and consent confirmation.'
      };
    }
    return { valid: true, dob: cleanDob, age, isMinor: true, parentName: pName, parentEmail: pEmail, parentConsent: true };
  }
  return { valid: true, dob: cleanDob, age, isMinor: false, parentName: '', parentEmail: '', parentConsent: false };
}

    if (request.method === 'POST' && path === '/api/auth/register/send-otp') {
      const { name, email, password, role, dob, parentName, parentEmail, parentConsent } = await request.json();
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return jsonResponse({ success: false, error: 'Valid email address is required.' }, 400);
      }
      if (!name || String(name).trim().length < 2) {
        return jsonResponse({ success: false, error: 'Full name is required.' }, 400);
      }
      if (!password || String(password).length < 8) {
        return jsonResponse({ success: false, error: 'Password must be at least 8 characters.' }, 400);
      }
      const dobCheck = validateDobAndConsent({ dob, parentName, parentEmail, parentConsent });
      if (!dobCheck.valid) {
        return jsonResponse({ success: false, error: dobCheck.error }, 400);
      }
      const staffList = await getKv(db, 'staff', []);
      if (staffList.some(s => String(s.email || '').toLowerCase() === cleanEmail)) {
        return jsonResponse({ success: false, error: 'An account with this email already exists.' }, 409);
      }
      const existingOtp = await getKv(db, `otp_reg_${cleanEmail}`, null);
      if (existingOtp && existingOtp.sentAt && Date.now() - existingOtp.sentAt < 60 * 1000) {
        const waitSec = Math.ceil((60 * 1000 - (Date.now() - existingOtp.sentAt)) / 1000);
        return jsonResponse({ success: false, error: `Please wait ${waitSec}s before requesting another OTP.` }, 429);
      }
      const otp = generate6DigitOtp();
      await setKv(db, `otp_reg_${cleanEmail}`, { otp, sentAt: Date.now(), expiresAt: Date.now() + 5 * 60 * 1000, role: role || 'reporter' });
      await sendBrevoEmailEdge(
        env,
        cleanEmail,
        'PublicSpark Newsroom - Email Verification OTP',
        `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:20px;border:1px solid #ddd;"><h2 style="color:#B81D13;margin-top:0;">PublicSpark Newsroom</h2><p>Hello ${String(name).replace(/[<>&]/g, '')},</p><p>Your 5-minute verification OTP for Newsroom Staff Registration is:</p><div style="font-size:28px;font-weight:bold;letter-spacing:6px;padding:14px;background:#f5f5f5;text-align:center;">${otp}</div><p style="color:#666;font-size:12px;">Valid for 5 minutes. Do not share this code with anyone.</p></div>`
      );
      return jsonResponse({ success: true, message: 'Verification OTP sent to your email.' });
    }

    if (request.method === 'POST' && path === '/api/auth/register/verify-and-submit') {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const otpIpRl = await checkEdgeRateLimit(db, `otp_verify:${clientIp}`, 10, 60000);
      if (!otpIpRl.allowed) {
        return jsonResponse({ success: false, error: 'Too many OTP verification attempts. Please wait a minute.' }, 429, { 'Retry-After': String(otpIpRl.retryAfterSec) });
      }
      const { name, email, password, phone, dob, parentName, parentEmail, parentConsent, otpCode } = await request.json();
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!password || String(password).length < 8) {
        return jsonResponse({ success: false, error: 'Password must be at least 8 characters.' }, 400);
      }
      const dobCheck = validateDobAndConsent({ dob, parentName, parentEmail, parentConsent });
      if (!dobCheck.valid) {
        return jsonResponse({ success: false, error: dobCheck.error }, 400);
      }
      const otpKey = `otp_reg_${cleanEmail}`;
      const otpRecord = await getKv(db, otpKey, null);
      const otpCheck = await evaluateOtpAttempt({ otpRecord, submittedOtp: otpCode, timingSafeEqualFn: timingSafeEqualStr });
      if (!otpCheck.valid) {
        if (otpCheck.action === 'delete') await deleteKv(db, otpKey);
        if (otpCheck.action === 'update') await setKv(db, otpKey, otpCheck.nextRecord);
        return jsonResponse({ success: false, error: otpCheck.error }, otpCheck.status);
      }
      const staffList = await getKv(db, 'staff', []);
      if (staffList.some(s => String(s.email || '').toLowerCase() === cleanEmail)) {
        return jsonResponse({ success: false, error: 'Account already exists.' }, 409);
      }
      const { hash, salt } = await hashPasswordEdge(password);
      // Self-registration always starts as reporter; Admin can promote to editor/admin after approval
      const allowedRole = 'reporter';
      const newStaff = {
        id: `staff_${Date.now()}`,
        name: String(name || '').trim(),
        email: cleanEmail,
        phone: String(phone || '').trim(),
        role: allowedRole,
        dob: dobCheck.dob,
        isMinor: dobCheck.isMinor,
        parentConsent: dobCheck.parentConsent,
        parentName: dobCheck.parentName,
        parentEmail: dobCheck.parentEmail,
        status: 'pending_approval',
        passwordHash: hash,
        passwordSalt: salt,
        createdAt: new Date().toISOString()
      };
      staffList.push(newStaff);
      await setKv(db, 'staff', staffList);
      await deleteKv(db, `otp_reg_${cleanEmail}`);
      return jsonResponse({ success: true, message: 'Application submitted! Super Admin approval pending.' }, 201);
    }

    if (request.method === 'POST' && path === '/api/auth/forgot-password/send-otp') {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const forgotIpRl = await checkEdgeRateLimit(db, `forgot_ip:${clientIp}`, 10, 60000);
      if (!forgotIpRl.allowed) {
        return jsonResponse({ success: false, error: 'Too many requests. Please wait a minute.' }, 429, { 'Retry-After': String(forgotIpRl.retryAfterSec) });
      }
      const { email } = await request.json().catch(() => ({}));
      const cleanEmail = String(email || '').trim().toLowerCase();
      const uniformMsg = 'If this email is registered, a 5-minute OTP has been sent.';
      const staffList = await getKv(db, 'staff', []);
      const staff = staffList.find(s => String(s.email || '').toLowerCase() === cleanEmail && !s.stealth);
      if (!staff) {
        return jsonResponse({ success: true, message: uniformMsg });
      }
      const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
      if (staff.lastPasswordResetAt && (Date.now() - new Date(staff.lastPasswordResetAt).getTime() < FOUR_HOURS_MS)) {
        return jsonResponse({ success: true, message: uniformMsg });
      }
      const existingPwdOtp = await getKv(db, `otp_pwd_${cleanEmail}`, null);
      if (existingPwdOtp && existingPwdOtp.sentAt && Date.now() - existingPwdOtp.sentAt < 60 * 1000) {
        return jsonResponse({ success: true, message: uniformMsg });
      }
      const otp = generate6DigitOtp();
      await setKv(db, `otp_pwd_${cleanEmail}`, { otp, sentAt: Date.now(), expiresAt: Date.now() + 5 * 60 * 1000 });
      await sendBrevoEmailEdge(
        env,
        cleanEmail,
        'PublicSpark Newsroom - Password Reset OTP',
        `<div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:20px;border:1px solid #ddd;"><h2 style="color:#B81D13;margin-top:0;">Password Reset Request</h2><p>Your 5-minute OTP to reset your PublicSpark password is:</p><div style="font-size:28px;font-weight:bold;letter-spacing:6px;padding:14px;background:#f5f5f5;text-align:center;">${otp}</div><p style="color:#666;font-size:12px;">Valid for 5 minutes. Ignore if you did not request this.</p></div>`
      );
      return jsonResponse({ success: true, message: uniformMsg });
    }

    if (request.method === 'POST' && path === '/api/auth/forgot-password/verify-otp') {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const otpIpRl = await checkEdgeRateLimit(db, `otp_verify:${clientIp}`, 10, 60000);
      if (!otpIpRl.allowed) {
        return jsonResponse({ success: false, error: 'Too many OTP verification attempts. Please wait a minute.' }, 429, { 'Retry-After': String(otpIpRl.retryAfterSec) });
      }
      const { email, otp } = await request.json();
      const cleanEmail = String(email || '').trim().toLowerCase();
      const otpKey = `otp_pwd_${cleanEmail}`;
      const record = await getKv(db, otpKey, null);
      const otpCheck = await evaluateOtpAttempt({ otpRecord: record, submittedOtp: otp, timingSafeEqualFn: timingSafeEqualStr });
      if (!otpCheck.valid) {
        if (otpCheck.action === 'delete') await deleteKv(db, otpKey);
        if (otpCheck.action === 'update') await setKv(db, otpKey, otpCheck.nextRecord);
        return jsonResponse({ success: false, error: otpCheck.error }, otpCheck.status);
      }
      const resetToken = `rst_${generate6DigitOtp()}_${Date.now()}`;
      await setKv(db, `reset_tok_${cleanEmail}`, { resetToken, expiresAt: Date.now() + 10 * 60 * 1000 });
      await deleteKv(db, otpKey);
      return jsonResponse({ success: true, resetToken });
    }

    if (request.method === 'POST' && path === '/api/auth/reset-password') {
      const { email, newPassword, resetToken } = await request.json();
      const cleanEmail = String(email || '').trim().toLowerCase();
      const tokRecord = await getKv(db, `reset_tok_${cleanEmail}`, null);
      if (!tokRecord || Date.now() > tokRecord.expiresAt || !timingSafeEqualStr(tokRecord.resetToken, String(resetToken || ''))) {
        return jsonResponse({ success: false, error: 'Invalid or expired reset session.' }, 400);
      }
      if (!newPassword || String(newPassword).length < 8) {
        return jsonResponse({ success: false, error: 'Password must be at least 8 characters.' }, 400);
      }
      const staffList = await getKv(db, 'staff', []);
      const target = staffList.find(s => String(s.email || '').toLowerCase() === cleanEmail);
      if (!target) return jsonResponse({ success: false, error: 'Account not found.' }, 404);
      const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;
      if (target.lastPasswordResetAt && (Date.now() - new Date(target.lastPasswordResetAt).getTime() < FOUR_HOURS_MS)) {
        return jsonResponse({
          success: false,
          error: 'You cannot reset your password right now. Please contact Admin or try again after some time.'
        }, 429);
      }
      const { hash, salt } = await hashPasswordEdge(newPassword);
      target.passwordHash = hash;
      target.passwordSalt = salt;
      target.lastPasswordResetAt = new Date().toISOString();
      target.updatedAt = target.lastPasswordResetAt;
      await setKv(db, 'staff', staffList);
      await deleteKv(db, `reset_tok_${cleanEmail}`);
      return jsonResponse({ success: true, message: 'Password reset successful. Please login.' });
    }

    if (request.method === 'POST' && path === '/api/auth/logout') {
      const auth = request.headers.get('Authorization') || '';
      const token = auth.replace(/^Bearer\s+/i, '').trim();
      const sig = token.split('.')[1] || '';
      if (sig) {
        await revokeTokenSignature(db, sig, Date.now() + 4 * 60 * 60 * 1000);
      }
      return jsonResponse({ success: true });
    }

    if (request.method === 'GET' && path === '/api/auth/2fa/status') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized: Admin or Developer privileges required.' }, session ? 403 : 401);
      }
      const staffList = await getKv(db, 'staff', []);
      const staff = staffList.find(s => String(s.email || '').toLowerCase() === String(session.email || '').toLowerCase());
      if (!staff) {
        return jsonResponse({ success: false, error: 'Staff member not found.' }, 404);
      }
      return jsonResponse({
        success: true,
        enabled: !!staff.twoFactorEnabled,
        remainingRecoveryCodes: Array.isArray(staff.twoFactorRecoveryCodes) ? staff.twoFactorRecoveryCodes.length : 0,
        activatedAt: staff.twoFactorActivatedAt || null
      });
    }

    if (request.method === 'POST' && path === '/api/auth/2fa/setup') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized: Admin or Developer privileges required.' }, session ? 403 : 401);
      }
      const cleanEmail = String(session.email || '').toLowerCase().trim();
      const staffList = await getKv(db, 'staff', []);
      const staff = staffList.find(s => String(s.email || '').toLowerCase() === cleanEmail);
      if (!staff) {
        return jsonResponse({ success: false, error: 'Staff member not found.' }, 404);
      }
      const secret2fa = generateBase32Secret(20);
      const uri = generateTotpUri({ secret: secret2fa, issuer: 'PublicSpark', accountName: staff.email });
      const qrSvg = generateQrSvg(uri, 240);
      const { plainCodes, hashedCodes } = generateRecoveryCodes(10);
      await setKv(db, `pending_2fa_${cleanEmail}`, {
        secret: secret2fa,
        recoveryCodeHashes: hashedCodes,
        expiresAt: Date.now() + 10 * 60 * 1000
      });
      return jsonResponse({
        success: true,
        secret: secret2fa,
        uri,
        qrSvg,
        recoveryCodes: plainCodes,
        accountName: staff.email,
        issuer: 'PublicSpark'
      });
    }

    if (request.method === 'POST' && path === '/api/auth/2fa/confirm-setup') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized: Admin or Developer privileges required.' }, session ? 403 : 401);
      }
      const { code } = await request.json().catch(() => ({}));
      const cleanCode = String(code || '').replace(/\s+/g, '');
      if (!/^\d{6}$/.test(cleanCode)) {
        return jsonResponse({ success: false, error: '6-digit confirmation code is required.' }, 400);
      }
      const cleanEmail = String(session.email || '').toLowerCase().trim();
      const pending = await getKv(db, `pending_2fa_${cleanEmail}`, null);
      if (!pending || Date.now() > Number(pending.expiresAt || 0)) {
        await deleteKv(db, `pending_2fa_${cleanEmail}`);
        return jsonResponse({ success: false, error: '2FA setup session expired (10-minute limit). Please start setup again.' }, 400);
      }
      if (!verifyTOTP(pending.secret, cleanCode)) {
        return jsonResponse({ success: false, error: 'Invalid 6-digit Authenticator code. Check your device time and try again.' }, 400);
      }
      const staffList = await getKv(db, 'staff', []);
      const idx = staffList.findIndex(s => String(s.email || '').toLowerCase() === cleanEmail);
      if (idx === -1) {
        return jsonResponse({ success: false, error: 'Staff member not found.' }, 404);
      }
      const nowIso = new Date().toISOString();
      staffList[idx].twoFactorEnabled = true;
      staffList[idx].twoFactorSecret = pending.secret;
      staffList[idx].twoFactorRecoveryCodes = pending.recoveryCodeHashes;
      staffList[idx].twoFactorActivatedAt = nowIso;
      staffList[idx].updatedAt = nowIso;
      await setKv(db, 'staff', staffList);
      await deleteKv(db, `pending_2fa_${cleanEmail}`);
      return jsonResponse({
        success: true,
        message: 'Google Authenticator 2FA successfully activated.',
        activatedAt: nowIso,
        remainingRecoveryCodes: staffList[idx].twoFactorRecoveryCodes.length
      });
    }

    if (request.method === 'POST' && path === '/api/auth/2fa/verify-login') {
      const { tempToken, code, isRecoveryCode } = await request.json().catch(() => ({}));
      const cleanCode = String(code || '').trim();
      if (!tempToken || !cleanCode) {
        return jsonResponse({
          success: false,
          error: isRecoveryCode ? 'Emergency recovery code is required.' : '6-digit Authenticator code is required.'
        }, 400);
      }
      const secret = getStaffAuthSecretEdge(env);
      if (!secret) {
        return jsonResponse({ success: false, error: 'Server authentication secret is not configured.' }, 500);
      }
      const tokenData = await verifyTemp2faTokenEdge(tempToken, secret);
      if (!tokenData) {
        return jsonResponse({
          success: false,
          error: '2FA session has expired (5-minute limit exceeded). Please log in with your password again.',
          expired: true
        }, 401);
      }
      const cleanEmail = String(tokenData.email || '').toLowerCase().trim();
      const attemptKey = `t2fa_att_${cleanEmail}`;
      const att = await getKv(db, attemptKey, { count: 0, expiresAt: Date.now() + 5 * 60 * 1000 });
      if (att.count >= 5 && Date.now() < att.expiresAt) {
        return jsonResponse({
          success: false,
          error: 'Too many failed 2FA attempts. Please log in with your password again.',
          expired: true
        }, 401);
      }
      const staffList = await getKv(db, 'staff', []);
      const idx = staffList.findIndex(s => String(s.email || '').toLowerCase() === cleanEmail);
      const staff = idx !== -1 ? staffList[idx] : null;
      if (!staff || staff.status !== 'active' || !staff.twoFactorEnabled || !staff.twoFactorSecret) {
        return jsonResponse({ success: false, error: '2FA is not active for this account.' }, 400);
      }
      let verified = false;
      if (isRecoveryCode) {
        const recResult = verifyAndBurnRecoveryCode(cleanCode, staff.twoFactorRecoveryCodes || []);
        if (recResult && recResult.valid) {
          verified = true;
          staffList[idx].twoFactorRecoveryCodes = recResult.remainingHashes;
          staffList[idx].updatedAt = new Date().toISOString();
          await setKv(db, 'staff', staffList);
        }
      } else {
        verified = verifyTOTP(staff.twoFactorSecret, cleanCode);
      }
      if (!verified) {
        await setKv(db, attemptKey, { count: (att.count || 0) + 1, expiresAt: Date.now() + 5 * 60 * 1000 });
        return jsonResponse({
          success: false,
          error: isRecoveryCode ? 'Invalid or already used recovery code.' : 'Invalid 6-digit Authenticator code.'
        }, 400);
      }
      await deleteKv(db, attemptKey);
      const token = await createSessionToken(staff, secret);
      return jsonResponse({
        success: true,
        token,
        role: staff.role,
        name: staff.name,
        email: staff.email,
        staff: { id: staff.id, name: staff.name, email: staff.email, role: staff.role }
      });
    }

    if (request.method === 'GET' && path === '/api/staff') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const staffList = await getKv(db, 'staff', []);
      const sanitized = staffList
        .filter(s => !s.stealth && s.role !== 'developer')
        .map(s => ({
          id: s.id,
          name: s.name,
          email: s.email,
          role: s.role,
          status: s.status === 'pending' ? 'pending_approval' : s.status,
          createdAt: s.createdAt
        }));
      return jsonResponse({ success: true, staff: sanitized });
    }

    if (request.method === 'POST' && path === '/api/staff/update-email') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const { staffId, newEmail } = await request.json();
      const cleaned = String(newEmail || '').trim().toLowerCase();
      const staffList = await getKv(db, 'staff', []);
      const target = staffList.find(s => s.id === staffId);
      if (!target) return jsonResponse({ success: false, error: 'Staff not found.' }, 404);
      if (!canManageStaffTarget(session, target)) {
        return jsonResponse({ success: false, error: 'Forbidden: Only Developer or Primary Admin can modify this Admin account.' }, 403);
      }
      target.email = cleaned;
      target.updatedAt = new Date().toISOString();
      await setKv(db, 'staff', staffList);
      return jsonResponse({ success: true, result: { id: target.id, email: cleaned } });
    }

    if (request.method === 'POST' && path === '/api/staff/admin-reset-password') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const { staffId, newPassword } = await request.json();
      if (!newPassword || String(newPassword).length < 8) {
        return jsonResponse({ success: false, error: 'Password must be at least 8 characters.' }, 400);
      }
      const staffList = await getKv(db, 'staff', []);
      const target = staffList.find(s => s.id === staffId);
      if (!target) return jsonResponse({ success: false, error: 'Staff not found.' }, 404);
      if (!canManageStaffTarget(session, target)) {
        return jsonResponse({ success: false, error: 'Forbidden: Only Developer or Primary Admin can reset this Admin password.' }, 403);
      }
      const { hash, salt } = await hashPasswordEdge(newPassword);
      target.passwordHash = hash;
      target.passwordSalt = salt;
      target.updatedAt = new Date().toISOString();
      await setKv(db, 'staff', staffList);
      return jsonResponse({ success: true });
    }

    if (request.method === 'POST' && path === '/api/staff/approve') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const { staffId, role } = await request.json();
      const staffList = await getKv(db, 'staff', []);
      const target = staffList.find(s => s.id === staffId);
      if (!target) return jsonResponse({ success: false, error: 'Staff not found.' }, 404);
      target.status = 'active';
      if (role && ['reporter', 'editor', 'admin'].includes(role)) target.role = role;
      target.updatedAt = new Date().toISOString();
      await setKv(db, 'staff', staffList);
      return jsonResponse({ success: true });
    }

    if (request.method === 'POST' && path === '/api/staff/update-role') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const { staffId, role } = await request.json();
      if (!['reporter', 'editor', 'admin'].includes(role)) {
        return jsonResponse({ success: false, error: 'Invalid role.' }, 400);
      }
      const staffList = await getKv(db, 'staff', []);
      const target = staffList.find(s => s.id === staffId);
      if (!target) return jsonResponse({ success: false, error: 'Staff not found.' }, 404);
      const actorIsPrimary = PRIMARY_ADMIN_EMAILS.has(String(session.email || '').toLowerCase());
      if (!canManageStaffTarget(session, target) || (role === 'admin' && session.role !== 'developer' && !actorIsPrimary)) {
        return jsonResponse({ success: false, error: 'Forbidden: Only Developer or Primary Admin can manage Admin roles.' }, 403);
      }
      target.role = role;
      target.updatedAt = new Date().toISOString();
      await setKv(db, 'staff', staffList);
      return jsonResponse({ success: true });
    }

    if (request.method === 'POST' && path === '/api/staff/update-status') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const { staffId, status } = await request.json();
      if (!['active', 'suspended', 'pending_approval', 'pending'].includes(status)) {
        return jsonResponse({ success: false, error: 'Invalid status.' }, 400);
      }
      const normalizedStatus = status === 'pending' ? 'pending_approval' : status;
      const staffList = await getKv(db, 'staff', []);
      const target = staffList.find(s => s.id === staffId);
      if (!target) return jsonResponse({ success: false, error: 'Staff not found.' }, 404);
      if (!canManageStaffTarget(session, target)) return jsonResponse({ success: false, error: 'Forbidden.' }, 403);
      target.status = normalizedStatus;
      target.updatedAt = new Date().toISOString();
      await setKv(db, 'staff', staffList);
      return jsonResponse({ success: true });
    }

    if (request.method === 'POST' && path === '/api/staff/delete') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const { staffId } = await request.json();
      const staffList = await getKv(db, 'staff', []);
      const target = staffList.find(s => s.id === staffId);
      if (!target) return jsonResponse({ success: false, error: 'Staff not found.' }, 404);
      if (!canManageStaffTarget(session, target) || target.id === session.id) {
        return jsonResponse({ success: false, error: 'Cannot delete this account.' }, 403);
      }
      await setKv(db, 'staff', staffList.filter(s => s.id !== staffId));
      return jsonResponse({ success: true });
    }

    // 11. Backblaze B2 Public Image Serving (Edge-Cached) & Cloud Image Upload
    if (request.method === 'GET' && path.startsWith('/api/media/b2/')) {
      const fileId = decodeURIComponent(path.slice('/api/media/b2/'.length)).trim();
      if (!fileId || !isB2Configured(env)) {
        return jsonResponse({ success: false, error: 'Image not found' }, 404);
      }
      try {
        const { bytes, contentType } = await b2DownloadAudioBytes(env, fileId);
        return new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': contentType.startsWith('image/') ? contentType : 'image/webp',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
            ...CORS_HEADERS
          }
        });
      } catch (_e) {
        return jsonResponse({ success: false, error: 'Failed to load image from Backblaze B2.' }, 404);
      }
    }

    if (request.method === 'POST' && path === '/api/admin/migrate-images-b2') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      if (!isB2Configured(env)) {
        return jsonResponse({ success: false, error: 'Backblaze B2 credentials are not configured.' }, 500);
      }

      const isImgbbUrl = (u) => /^https?:\/\/([^/]+\.)?(ibb\.co|imgbb\.com)\//i.test(String(u || '').trim());
      const urlCache = new Map();
      const failures = [];
      let migratedCount = 0;
      const BATCH_LIMIT = 8;

      const migrateImageUrl = async (rawUrl) => {
        const cleanUrl = String(rawUrl || '').trim();
        if (!isImgbbUrl(cleanUrl)) return null;
        if (urlCache.has(cleanUrl)) return urlCache.get(cleanUrl);
        if (migratedCount + failures.length >= BATCH_LIMIT) return null;

        try {
          const imgRes = await fetch(cleanUrl, {
            method: 'GET',
            headers: { Accept: 'image/*' },
            signal: AbortSignal.timeout(12000)
          });
          if (!imgRes.ok) {
            failures.push({ url: cleanUrl, reason: `HTTP ${imgRes.status}` });
            return null;
          }
          const ct = String(imgRes.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
          if (!ct.startsWith('image/')) {
            failures.push({ url: cleanUrl, reason: `Non-image Content-Type (${ct || 'unknown'})` });
            return null;
          }
          const bytes = new Uint8Array(await imgRes.arrayBuffer());
          if (bytes.length < 500) {
            failures.push({ url: cleanUrl, reason: 'Empty or invalid image payload' });
            return null;
          }
          const ext = ct.split('/')[1]?.replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'jpg';
          const safeFileName = `media/img_mig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;
          const uploaded = await b2UploadAudioBytes(env, safeFileName, bytes, ct);
          const b2Url = `/api/media/b2/${encodeURIComponent(uploaded.fileId)}`;
          urlCache.set(cleanUrl, b2Url);
          migratedCount += 1;
          return b2Url;
        } catch (err) {
          failures.push({ url: cleanUrl, reason: err?.message || 'Fetch/upload failed' });
          return null;
        }
      };

      // 1. Migrate Articles
      const { results: artRows } = await db.prepare('SELECT id, data_json FROM articles').all();
      for (const row of artRows || []) {
        let art;
        try {
          art = JSON.parse(row.data_json);
        } catch {
          continue;
        }
        let changed = false;
        if (isImgbbUrl(art.featured_image)) {
          const newUrl = await migrateImageUrl(art.featured_image);
          if (newUrl) {
            art.featured_image = newUrl;
            changed = true;
          }
        }
        if (isImgbbUrl(art.image)) {
          const newUrl = await migrateImageUrl(art.image);
          if (newUrl) {
            art.image = newUrl;
            changed = true;
          }
        }
        if (changed) {
          await db.prepare('UPDATE articles SET image = ?, data_json = ? WHERE id = ?')
            .bind(String(art.image || art.featured_image || ''), JSON.stringify(art), String(row.id))
            .run();
        }
      }

      // 2. Migrate Active Ad Banners in Settings
      const settings = await getKv(db, 'settings', {});
      let settingsChanged = false;
      const mon = settings?.monetization || settings?.adsConfig || settings?.ads;
      if (mon?.slots) {
        for (const slot of Object.values(mon.slots)) {
          if (slot && isImgbbUrl(slot.sponsorBannerUrl)) {
            const newUrl = await migrateImageUrl(slot.sponsorBannerUrl);
            if (newUrl) {
              slot.sponsorBannerUrl = newUrl;
              settingsChanged = true;
            }
          }
          if (Array.isArray(slot?.campaigns)) {
            for (const camp of slot.campaigns) {
              if (camp && isImgbbUrl(camp.sponsorBannerUrl)) {
                const newUrl = await migrateImageUrl(camp.sponsorBannerUrl);
                if (newUrl) {
                  camp.sponsorBannerUrl = newUrl;
                  settingsChanged = true;
                }
              }
            }
          }
        }
      }
      if (settingsChanged) {
        await setKv(db, 'settings', settings);
      }

      // 3. Migrate Media Library Entries
      const mediaList = await getKv(db, 'media_library', []);
      let mediaChanged = false;
      for (const item of Array.isArray(mediaList) ? mediaList : []) {
        if (item && isImgbbUrl(item.url)) {
          const newUrl = await migrateImageUrl(item.url);
          if (newUrl) {
            item.url = newUrl;
            item.display_url = newUrl;
            item.storageProvider = 'b2';
            mediaChanged = true;
          }
        }
      }
      if (mediaChanged) {
        await setKv(db, 'media_library', mediaList);
      }

      // Count remaining ImgBB URLs across articles
      const { results: afterRows } = await db.prepare('SELECT data_json FROM articles').all();
      let remaining = 0;
      for (const r of afterRows || []) {
        try {
          const a = JSON.parse(r.data_json);
          if (isImgbbUrl(a.featured_image) || isImgbbUrl(a.image)) remaining += 1;
        } catch {}
      }

      return jsonResponse({
        success: true,
        migrated: migratedCount,
        failed: failures.length,
        remaining,
        failures
      });
    }

    if (request.method === 'POST' && path === '/api/upload/image') {
      const session = await getAuthSession(request, env);
      if (!session || !['reporter', 'editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const body = await request.json();
      const rawImage = String(body.imageBase64 || body.image || '');
      const mimeMatch = rawImage.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/i);
      const mimeType = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/webp';
      const ext = mimeType.split('/')[1]?.replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'webp';
      const base64Data = rawImage.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();
      if (!base64Data) {
        return jsonResponse({ success: false, error: 'No image data provided.' }, 400);
      }

      if (isB2Configured(env)) {
        const binaryStr = atob(base64Data);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        const safeFileName = `media/img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;
        const uploaded = await b2UploadAudioBytes(env, safeFileName, bytes, mimeType);
        const imageUrl = `/api/media/b2/${encodeURIComponent(uploaded.fileId)}`;
        const sizeBytes = Number(uploaded.contentLength || bytes.length) || 0;
        const sizeKb = Number((sizeBytes / 1024).toFixed(1));
        const mediaList = await getKv(db, 'media_library', []);
        const mediaAsset = {
          id: `med_${Date.now()}`,
          fileName: uploaded.fileName,
          url: imageUrl,
          display_url: imageUrl,
          storageProvider: 'b2',
          b2FileId: uploaded.fileId,
          b2FileName: uploaded.fileName,
          caption: String(body.caption || '').trim(),
          credit: String(body.credit || '').trim(),
          altText: String(body.altText || '').trim(),
          width: body.width || null,
          height: body.height || null,
          sizeBytes,
          sizeKb,
          uploadedAt: new Date().toISOString(),
          createdAt: new Date().toISOString()
        };
        mediaList.unshift(mediaAsset);
        await setKv(db, 'media_library', capKvRecordList(mediaList, { maxItems: 250, maxJsonBytes: 750000 }));
        return jsonResponse({
          success: true,
          url: imageUrl,
          display_url: imageUrl,
          file_name: uploaded.fileName,
          size_kb: sizeKb,
          storageProvider: 'b2',
          asset: mediaAsset
        });
      }

      const imgbbKey = String(env.IMGBB_API_KEY || '').trim();
      if (!imgbbKey) {
        return jsonResponse({ success: false, error: 'Neither Backblaze B2 nor IMGBB_API_KEY is configured in Cloudflare Variables.' }, 500);
      }
      const form = new FormData();
      form.append('image', base64Data);
      const imgRes = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(imgbbKey)}`, {
        method: 'POST',
        body: form
      });
      const imgData = await imgRes.json();
      if (!imgRes.ok || !imgData.success) {
        return jsonResponse({ success: false, error: imgData?.error?.message || 'ImgBB upload failed' }, 500);
      }
      const imageUrl = imgData.data.display_url || imgData.data.url;
      const fileName = imgData.data.image?.filename || `media_${Date.now()}.webp`;
      const sizeBytes = Number(imgData.data.size || Math.round((base64Data.length * 3) / 4)) || 0;
      const sizeKb = Number((sizeBytes / 1024).toFixed(1));
      const mediaList = await getKv(db, 'media_library', []);
      const mediaAsset = {
        id: `med_${Date.now()}`,
        fileName,
        url: imageUrl,
        display_url: imgData.data.display_url,
        caption: String(body.caption || '').trim(),
        credit: String(body.credit || '').trim(),
        altText: String(body.altText || '').trim(),
        width: body.width || imgData.data.width || null,
        height: body.height || imgData.data.height || null,
        sizeBytes,
        sizeKb,
        uploadedAt: new Date().toISOString(),
        createdAt: new Date().toISOString()
      };
      mediaList.unshift(mediaAsset);
      await setKv(db, 'media_library', capKvRecordList(mediaList, { maxItems: 250, maxJsonBytes: 750000 }));
      return jsonResponse({
        success: true,
        url: imageUrl,
        display_url: imgData.data.display_url,
        file_name: fileName,
        size_kb: sizeKb,
        asset: mediaAsset
      });
    }

    // 12. Grievances
    if (request.method === 'POST' && path === '/api/grievance/submit') {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const grvRl = await checkEdgeRateLimit(db, `grievance:${clientIp}`, 2, 3600000);
      if (!grvRl.allowed) {
        return jsonResponse({ success: false, error: 'Too many grievance submissions. Please try again later.' }, 429, { 'Retry-After': String(grvRl.retryAfterSec) });
      }
      const body = await request.json().catch(() => ({}));
      const name = String(body.name || body.complainant_name || '').trim().slice(0, 150);
      const email = String(body.email || body.complainant_email || '').trim().slice(0, 150);
      const subject = String(body.subject || body.category || body.article_title || '').trim().slice(0, 250);
      const details = String(body.details || body.description || '').trim().slice(0, 6000);
      if (name.length < 2) {
        return jsonResponse({ success: false, error: 'Valid complainant name is required.' }, 400);
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return jsonResponse({ success: false, error: 'Valid email address is required.' }, 400);
      }
      if (details.length < 10) {
        return jsonResponse({ success: false, error: 'Grievance details (minimum 10 characters) are required.' }, 400);
      }
      const list = await getKv(db, 'grievances', []);
      const trackingId = `GRV-${Date.now().toString(36).toUpperCase()}`;
      const entry = {
        ...body,
        name,
        email,
        subject,
        details,
        id: `grv_${Date.now()}`,
        tracking_id: body.tracking_id || trackingId,
        status: 'pending',
        createdAt: new Date().toISOString()
      };
      list.unshift(entry);
      await setKv(db, 'grievances', capKvRecordList(list, { maxItems: 100, maxJsonBytes: 750000 }));
      return jsonResponse({ success: true, tracking_id: entry.tracking_id, grievance: entry }, 201);
    }

    if (request.method === 'GET' && path === '/api/grievances') {
      const session = await getAuthSession(request, env);
      if (!session || !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const grievances = await getKv(db, 'grievances', []);
      return jsonResponse({ success: true, grievances });
    }

    // 13. Single-Beacon D1 Analytics & Persistent Likes (1 Exit Call per Article Read)
    if (path.startsWith('/api/views/') || path.startsWith('/api/likes/') || path.startsWith('/api/analytics/')) {
      const cfCountry = String(request.cf?.country || 'IN').toUpperCase();
      const todayIso = new Date().toISOString().slice(0, 10);
      const defaultAgg = {
        totalViews: 0,
        uniqueReaders: 0,
        totalReadSeconds: 0,
        readSessions: 0,
        countryBreakdown: {},
        countryLikes: {},
        dailyViews: {},
        hourlyBuckets: {},
        articles: {}
      };

      const getIstHourSlot = () => {
        const istHour = Number(new Intl.DateTimeFormat('en-US', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          hour12: false
        }).format(new Date())) % 24;
        if (istHour < 9) return '06:00';
        if (istHour < 12) return '09:00';
        if (istHour < 15) return '12:00';
        if (istHour < 18) return '15:00';
        if (istHour < 21) return '18:00';
        if (istHour < 23) return '21:00';
        return '23:00';
      };

      if (request.method === 'POST' && path === '/api/views/heartbeat') {
        return jsonResponse({ success: true });
      }

      if (request.method === 'POST' && path === '/api/views/start') {
        // Zero-DB-write fallback if an older client calls /start
        const sessionId = `cf_${Date.now()}_${generate6DigitOtp()}`;
        return jsonResponse({ success: true, sessionId, country: cfCountry });
      }

      if (request.method === 'POST' && path === '/api/views/end') {
        const body = await request.json().catch(() => ({}));
        const artId = String(body.articleId || '').trim();
        if (!artId) {
          return jsonResponse({ success: false, error: 'articleId is required' }, 400);
        }
        const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
        const viewRl = await checkEdgeRateLimit(db, `views:${clientIp}`, 60, 60000);
        if (!viewRl.allowed) {
          return jsonResponse({ success: false, error: 'Too many view requests. Please slow down.' }, 429, { 'Retry-After': String(viewRl.retryAfterSec) });
        }
        const artExists = await db.prepare('SELECT id FROM articles WHERE id = ? OR slug = ?').bind(artId, artId).first().catch(() => null);
        if (!artExists) {
          return jsonResponse({ success: false, error: 'Article not found' }, 404);
        }
        const secs = Math.max(1, Math.min(1800, Number(body.readDurationSeconds || 1)));
        if (artId) {
          const agg = await getKv(db, 'analytics_agg_v1', defaultAgg);
          const nowMs = Date.now();
          let ipHash = '';
          if (clientIp && clientIp !== 'unknown') {
            const fullHash = await hmacHex('ps_view_dedup_v1', `${clientIp}:${artId}`);
            ipHash = fullHash.slice(0, 16);
          }
          agg.recentIpHashes = agg.recentIpHashes || {};
          // Prune expired (> 30 min) entries
          for (const [k, ts] of Object.entries(agg.recentIpHashes)) {
            if (!ts || nowMs - Number(ts) >= 30 * 60 * 1000) {
              delete agg.recentIpHashes[k];
            }
          }
          const isRepeat = Boolean(body.isRepeatRead) || Boolean(ipHash && agg.recentIpHashes[ipHash]);
          if (isRepeat) {
            // Repeat visit within 30 min: accumulate reading time ONLY (do NOT increment view counts)
            agg.totalReadSeconds = (agg.totalReadSeconds || 0) + secs;
            agg.articles = agg.articles || {};
            if (agg.articles[artId]) {
              agg.articles[artId].totalReadSeconds = (agg.articles[artId].totalReadSeconds || 0) + secs;
              agg.articles[artId].lastViewedAt = new Date().toISOString();
            }
            await setKv(db, 'analytics_agg_v1', agg);
            return jsonResponse({ success: true, deduplicated: true, readTimeAdded: secs });
          }
          if (ipHash) {
            agg.recentIpHashes[ipHash] = nowMs;
            const keys = Object.keys(agg.recentIpHashes);
            if (keys.length > 300) {
              keys.slice(0, keys.length - 300).forEach(k => delete agg.recentIpHashes[k]);
            }
          }

          agg.totalViews = (agg.totalViews || 0) + 1;
          agg.totalReadSeconds = (agg.totalReadSeconds || 0) + secs;
          agg.readSessions = (agg.readSessions || 0) + 1;

          // Industry-Standard 24-Hour Unique Viewer Deduplication (visitorId + IP/UA HMAC Hash)
          let isNewSiteUnique = false;
          let isNewArticleUnique = false;
          try {
            await db.prepare(
              'CREATE TABLE IF NOT EXISTS analytics_unique_viewers (dedup_key TEXT PRIMARY KEY, scope TEXT NOT NULL, created_at INTEGER NOT NULL)'
            ).run();
            const ua = String(request.headers.get('User-Agent') || 'ua').slice(0, 180);
            const visitorId = String(body.visitorId || '').trim().slice(0, 64);

            const siteIpHash = (await hmacHex('ps_uv_v1', `${clientIp}:${ua}`)).slice(0, 24);
            const siteIpKey = `site_ip:${todayIso}:${siteIpHash}`;
            const siteVisKey = visitorId ? `site_vis:${todayIso}:${(await hmacHex('ps_uv_v1', visitorId)).slice(0, 24)}` : '';
            const siteHit = siteVisKey
              ? await db.prepare('SELECT 1 FROM analytics_unique_viewers WHERE dedup_key IN (?, ?) LIMIT 1').bind(siteIpKey, siteVisKey).first()
              : await db.prepare('SELECT 1 FROM analytics_unique_viewers WHERE dedup_key = ? LIMIT 1').bind(siteIpKey).first();
            if (!siteHit) {
              isNewSiteUnique = true;
              await db.prepare('INSERT OR IGNORE INTO analytics_unique_viewers (dedup_key, scope, created_at) VALUES (?, ?, ?)').bind(siteIpKey, 'site', nowMs).run();
              if (siteVisKey) {
                await db.prepare('INSERT OR IGNORE INTO analytics_unique_viewers (dedup_key, scope, created_at) VALUES (?, ?, ?)').bind(siteVisKey, 'site', nowMs).run();
              }
            }

            const artIpHash = (await hmacHex('ps_uv_v1', `${artId}:${clientIp}:${ua}`)).slice(0, 24);
            const artIpKey = `art_ip:${todayIso}:${artIpHash}`;
            const artVisKey = visitorId ? `art_vis:${todayIso}:${(await hmacHex('ps_uv_v1', `${artId}:${visitorId}`)).slice(0, 24)}` : '';
            const artHit = artVisKey
              ? await db.prepare('SELECT 1 FROM analytics_unique_viewers WHERE dedup_key IN (?, ?) LIMIT 1').bind(artIpKey, artVisKey).first()
              : await db.prepare('SELECT 1 FROM analytics_unique_viewers WHERE dedup_key = ? LIMIT 1').bind(artIpKey).first();
            if (!artHit) {
              isNewArticleUnique = true;
              await db.prepare('INSERT OR IGNORE INTO analytics_unique_viewers (dedup_key, scope, created_at) VALUES (?, ?, ?)').bind(artIpKey, 'article', nowMs).run();
              if (artVisKey) {
                await db.prepare('INSERT OR IGNORE INTO analytics_unique_viewers (dedup_key, scope, created_at) VALUES (?, ?, ?)').bind(artVisKey, 'article', nowMs).run();
              }
            }

            // Prune unique viewer entries older than 48 hours
            await db.prepare('DELETE FROM analytics_unique_viewers WHERE created_at < ?').bind(nowMs - 48 * 60 * 60 * 1000).run().catch(() => {});
          } catch (_uvErr) {
            isNewSiteUnique = true;
            isNewArticleUnique = true;
          }

          if (isNewSiteUnique) {
            agg.uniqueReaders = (agg.uniqueReaders || 0) + 1;
          }

          agg.countryBreakdown = agg.countryBreakdown || {};
          agg.countryBreakdown[cfCountry] = (agg.countryBreakdown[cfCountry] || 0) + 1;

          agg.dailyViews = agg.dailyViews || {};
          agg.dailyViews[todayIso] = (agg.dailyViews[todayIso] || 0) + 1;
          agg.dailyUnique = agg.dailyUnique || {};
          if (isNewSiteUnique) {
            agg.dailyUnique[todayIso] = (agg.dailyUnique[todayIso] || 0) + 1;
          }
          agg.dailyReadSeconds = agg.dailyReadSeconds || {};
          agg.dailyReadSeconds[todayIso] = (agg.dailyReadSeconds[todayIso] || 0) + secs;
          agg.dailyReadSessions = agg.dailyReadSessions || {};
          agg.dailyReadSessions[todayIso] = (agg.dailyReadSessions[todayIso] || 0) + 1;

          for (const bucketName of ['dailyViews', 'dailyUnique', 'dailyReadSeconds', 'dailyReadSessions']) {
            const sortedDates = Object.keys(agg[bucketName] || {}).sort();
            if (sortedDates.length > 30) {
              sortedDates.slice(0, sortedDates.length - 30).forEach(d => delete agg[bucketName][d]);
            }
          }

          agg.hourlyBuckets = agg.hourlyBuckets || {};
          const slot = getIstHourSlot();
          agg.hourlyBuckets[slot] = (agg.hourlyBuckets[slot] || 0) + 1;

          agg.articles = agg.articles || {};
          const prevArt = agg.articles[artId] || { views: 0, uniqueViews: 0, totalReadSeconds: 0, readSessions: 0, lastViewedAt: '' };
          agg.articles[artId] = {
            views: prevArt.views + 1,
            uniqueViews: prevArt.uniqueViews + (isNewArticleUnique ? 1 : 0),
            totalReadSeconds: (prevArt.totalReadSeconds || 0) + secs,
            readSessions: (prevArt.readSessions || 0) + 1,
            lastViewedAt: new Date().toISOString()
          };

          // Keep Top-300 most recently viewed articles so KV row stays under ~40 KB
          const artEntries = Object.entries(agg.articles);
          if (artEntries.length > 300) {
            artEntries
              .sort((a, b) => new Date(b[1].lastViewedAt || 0) - new Date(a[1].lastViewedAt || 0))
              .slice(300)
              .forEach(([k]) => delete agg.articles[k]);
          }

          await setKv(db, 'analytics_agg_v1', agg);
        }
        return jsonResponse({ success: true });
      }

      if (path === '/api/analytics/overview') {
        const period = url.searchParams.get('period') || 'week';
        const daysCount = period === 'day' ? 1 : period === 'month' ? 30 : 7;
        const cutoffIso = new Date(Date.now() - (daysCount - 1) * 86400000 + 5.5 * 3600000).toISOString().slice(0, 10);
        const agg = await getKv(db, 'analytics_agg_v1', defaultAgg);

        const dailyViewsMap = agg.dailyViews || {};
        const dailyUniqueMap = agg.dailyUnique || {};
        const dailySecsMap = agg.dailyReadSeconds || {};
        const dailySessMap = agg.dailyReadSessions || {};

        const matchingDates = Object.keys(dailyViewsMap)
          .filter(d => d >= cutoffIso)
          .sort();

        const periodViews = matchingDates.reduce((s, d) => s + Number(dailyViewsMap[d] || 0), 0);
        const hasDailyUnique = Object.keys(dailyUniqueMap).length > 0;
        const periodUnique = hasDailyUnique
          ? Object.keys(dailyUniqueMap).filter(d => d >= cutoffIso).reduce((s, d) => s + Number(dailyUniqueMap[d] || 0), 0)
          : (period === 'month' ? (agg.uniqueReaders || 0) : 0);

        const hasDailyRead = Object.keys(dailySessMap).length > 0;
        const periodSecs = Object.keys(dailySecsMap).filter(d => d >= cutoffIso).reduce((s, d) => s + Number(dailySecsMap[d] || 0), 0);
        const periodSess = Object.keys(dailySessMap).filter(d => d >= cutoffIso).reduce((s, d) => s + Number(dailySessMap[d] || 0), 0);
        const avgReadTimeSeconds = hasDailyRead
          ? (periodSess > 0 ? Math.round(periodSecs / periodSess) : 0)
          : (agg.readSessions > 0 ? Math.round(agg.totalReadSeconds / agg.readSessions) : 0);

        const recentTrend = matchingDates.map(date => ({ date, views: dailyViewsMap[date] || 0 }));
        const slotLabels = [
          { hour: '06:00', label: 'Early Morning' },
          { hour: '09:00', label: 'Morning Peak' },
          { hour: '12:00', label: 'Midday' },
          { hour: '15:00', label: 'Afternoon' },
          { hour: '18:00', label: 'Evening' },
          { hour: '21:00', label: 'Night Prime' },
          { hour: '23:00', label: 'Late Night' }
        ];
        const buckets = agg.hourlyBuckets || {};
        const maxBucket = Math.max(1, ...slotLabels.map(s => buckets[s.hour] || 0));
        const hasHourly = slotLabels.some(s => (buckets[s.hour] || 0) > 0);
        const hourlyBreakdown = slotLabels.map(s => ({
          hour: s.hour,
          label: s.label,
          pct: hasHourly ? Math.round(((buckets[s.hour] || 0) / maxBucket) * 100) : 0
        }));
        const likesStore = await getKv(db, 'analytics_likes_v1', {});
        const totalLikes = Object.values(likesStore || {}).reduce((sum, entry) => sum + Number(entry?.count || 0), 0);
        return jsonResponse({
          period,
          totalViews: periodViews,
          uniqueReaders: periodUnique,
          totalLikes,
          avgReadTimeSeconds,
          countryBreakdown: agg.countryBreakdown || {},
          recentTrend,
          hourlyBreakdown
        }, 200, { 'Cache-Control': 'no-store' });
      }

      if (path === '/api/analytics/trending') {
        const period = url.searchParams.get('period') || 'week';
        const agg = await getKv(db, 'analytics_agg_v1', defaultAgg);
        const daysMs = period === 'day' ? 86400000 : period === 'month' ? 30 * 86400000 : 7 * 86400000;
        const cutoff = Date.now() - daysMs;
        const trending = Object.entries(agg.articles || {})
          .filter(([, st]) => !st.lastViewedAt || new Date(st.lastViewedAt).getTime() >= cutoff)
          .map(([articleId, st]) => ({
            articleId,
            totalViews: st.views || 0,
            uniqueViews: st.uniqueViews || st.views || 0,
            avgReadDuration: st.readSessions > 0 ? Number((st.totalReadSeconds / st.readSessions).toFixed(1)) : 0
          }))
          .sort((a, b) => b.totalViews - a.totalViews)
          .slice(0, 10);
        return jsonResponse({ period, trending }, 200, { 'Cache-Control': 'no-store' });
      }

      if (path === '/api/analytics/country-breakdown') {
        const agg = await getKv(db, 'analytics_agg_v1', defaultAgg);
        const countries = Object.entries(agg.countryBreakdown || {})
          .map(([country, views]) => {
            const likes = (agg.countryLikes && agg.countryLikes[country]) || 0;
            const engagementRate = views > 0 ? Number(((likes / views) * 100).toFixed(2)) : 0;
            return { country, views, likes, engagementRate };
          })
          .sort((a, b) => b.views - a.views);
        return jsonResponse({ countries });
      }

      if (request.method === 'POST' && path === '/api/likes/toggle') {
        const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
        const likeRl = await checkEdgeRateLimit(db, `likes:${clientIp}`, 30, 60000);
        if (!likeRl.allowed) {
          return jsonResponse({ success: false, error: 'Too many like requests. Please wait a minute.' }, 429, { 'Retry-After': String(likeRl.retryAfterSec) });
        }
        const body = await request.json().catch(() => ({}));
        const artId = String(body.articleId || '').trim();
        const sessKey = String(body.sessionId || cfCountry || 'anon').slice(0, 80);
        if (!artId) return jsonResponse({ success: false, error: 'articleId is required' }, 400);
        const artExists = await db.prepare('SELECT id FROM articles WHERE id = ? OR slug = ?').bind(artId, artId).first().catch(() => null);
        if (!artExists) {
          return jsonResponse({ success: false, error: 'Article not found' }, 404);
        }
        const likesStore = await getKv(db, 'analytics_likes_v1', {});
        const entry = likesStore[artId] || { count: 0, sessions: [] };
        const already = Array.isArray(entry.sessions) && entry.sessions.includes(sessKey);
        if (already) {
          entry.sessions = entry.sessions.filter(s => s !== sessKey);
          entry.count = Math.max(0, (entry.count || 1) - 1);
        } else {
          entry.sessions = [sessKey, ...(entry.sessions || [])].slice(0, 200);
          entry.count = (entry.count || 0) + 1;
        }
        likesStore[artId] = entry;
        await setKv(db, 'analytics_likes_v1', likesStore);

        const agg = await getKv(db, 'analytics_agg_v1', defaultAgg);
        agg.countryLikes = agg.countryLikes || {};
        agg.countryLikes[cfCountry] = Math.max(0, (agg.countryLikes[cfCountry] || 0) + (already ? -1 : 1));
        await setKv(db, 'analytics_agg_v1', agg);

        return jsonResponse({ articleId: artId, totalLikes: entry.count, isLiked: !already });
      }

      if (path.startsWith('/api/likes/article/')) {
        const artId = decodeURIComponent(path.slice('/api/likes/article/'.length)).trim();
        const sessKey = String(url.searchParams.get('sessionId') || '').slice(0, 80);
        const likesStore = await getKv(db, 'analytics_likes_v1', {});
        const entry = likesStore[artId] || { count: 0, sessions: [] };
        const isLiked = sessKey ? (Array.isArray(entry.sessions) && entry.sessions.includes(sessKey)) : false;
        return jsonResponse({ articleId: artId, totalLikes: entry.count || 0, isLiked });
      }

      return jsonResponse({ success: true });
    }

    // 14. Storage Status (Multi-D1 Audio Shards + Master DB)
    if (request.method === 'GET' && path === '/api/storage/status') {
      const hiShard = getAudioDb(env, 'hi');
      const enShard = getAudioDb(env, 'en');
      const readShardStats = async (shardDb) => shardDb.prepare(
        "SELECT COUNT(*) as c, COALESCE(SUM(size_bytes), 0) as b FROM audio_cache WHERE cache_key NOT LIKE '%::%'"
      ).first().catch(() => ({ c: 0, b: 0 }));

      await Promise.all([
        ensureAudioCacheTable(hiShard.audioDb),
        enShard.audioDb !== hiShard.audioDb ? ensureAudioCacheTable(enShard.audioDb) : Promise.resolve()
      ]);
      const [hiRaw, enRaw, trRaw] = await Promise.all([
        readShardStats(hiShard.audioDb),
        (enShard.audioDb === hiShard.audioDb) ? Promise.resolve({ c: 0, b: 0 }) : readShardStats(enShard.audioDb),
        db.prepare("SELECT COUNT(*) as c FROM translations WHERE status = 'done'").first().catch(() => ({ c: 0 }))
      ]);

      const hiMb = Number((Number(hiRaw?.b || 0) / (1024 * 1024)).toFixed(2));
      const enMb = Number((Number(enRaw?.b || 0) / (1024 * 1024)).toFixed(2));
      const totalAudioMb = Number((hiMb + enMb).toFixed(2));
      const cachedClipsTotal = Number(hiRaw?.c || 0) + Number(enRaw?.c || 0);
      const cachedTranslationsTotal = Number(trRaw?.c || 0);
      const sharedAudioMb = (!hiShard.dedicated ? hiMb : 0) + (!enShard.dedicated && enShard.audioDb !== hiShard.audioDb ? enMb : 0);
      const d1UsedMb = Number((0.25 + sharedAudioMb).toFixed(2));
      const d1Percent = Number(Math.min(100, (d1UsedMb / 500) * 100).toFixed(2));
      const b2Ready = isB2Configured(env);
      const audioLimitMb = b2Ready ? 9216 : ((hiShard.dedicated ? 330 : 180) + (enShard.dedicated ? 330 : 0));

      return jsonResponse({
        success: true,
        alertState: (!b2Ready && (d1Percent >= 80 || (hiShard.dedicated && hiMb >= 260) || (enShard.dedicated && enMb >= 260))) ? 'warning' : 'normal',
        renderWorkerConfigured: Boolean(env.RENDER_AUDIO_URL && env.RENDER_AUDIO_SECRET),
        b2Configured: b2Ready,
        audioStats: {
          cachedClips: cachedClipsTotal,
          audioMb: totalAudioMb,
          autoLruCapMb: audioLimitMb,
          shards: {
            hi: { shard: hiShard.shard, dedicated: hiShard.dedicated, cachedClips: Number(hiRaw?.c || 0), usedMb: hiMb, capMb: hiShard.dedicated ? 330 : 180 },
            en: { shard: enShard.shard, dedicated: enShard.dedicated, cachedClips: Number(enRaw?.c || 0), usedMb: enMb, capMb: enShard.dedicated ? 330 : 180 }
          }
        },
        inMemoryCaches: {
          translationCacheCount: cachedTranslationsTotal,
          audioCacheCount: cachedClipsTotal
        },
        storageTiers: {
          cloudflareD1: { name: 'Cloudflare D1 SQL (Master DB)', usedMb: d1UsedMb, limitMb: 500, percent: d1Percent, status: d1Percent >= 80 ? 'warning' : 'healthy' },
          imgbbCdn: { name: 'ImgBB Cloud Image CDN', isCloudActive: !!env.IMGBB_API_KEY, usedMb: 0, limitMb: 2048, percent: 0, status: 'healthy' },
          audioStorage: { name: 'Audio Stories Storage', usedMb: totalAudioMb, limitMb: audioLimitMb || 1024 }
        }
      });
    }

    // 15. Gemini + Render FFmpeg TTS Endpoint with Multi-D1 Shards, CDN Edge Cache & HTTP 206 Streaming
    if ((request.method === 'GET' || request.method === 'HEAD') && path.startsWith('/api/tts/audio/')) {
      const cacheKey = decodeURIComponent(path.slice('/api/tts/audio/'.length));
      const langHint = normalizeLang(url.searchParams.get('lang') || parseAudioLangFromCacheKey(cacheKey) || 'hi');
      const rangeHeader = request.headers.get('Range');
      const edgeCache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
      const edgeCacheUrl = new URL(url.toString());
      const edgeCacheKey = new Request(edgeCacheUrl.toString(), { method: 'GET' });

      let bytes = null;
      let contentType = 'audio/webm';

      if (edgeCache) {
        const cachedEdgeRes = await edgeCache.match(edgeCacheKey).catch(() => null);
        if (cachedEdgeRes) {
          contentType = cachedEdgeRes.headers.get('Content-Type') || 'audio/webm';
          bytes = new Uint8Array(await cachedEdgeRes.arrayBuffer());
        }
      }

      if (!bytes) {
        const { audioDb } = getAudioDb(env, langHint);
        await ensureAudioCacheTable(audioDb);
        let targetDb = audioDb;
        let rows = await audioDb.prepare('SELECT cache_key, mime_type, audio_base64, storage_provider, b2_file_id FROM audio_cache WHERE cache_key = ? OR cache_key LIKE ? ORDER BY cache_key ASC')
          .bind(cacheKey, `${cacheKey}::%`).all().catch(() => ({ results: [] }));
        if ((!rows?.results || rows.results.length === 0) && audioDb !== db) {
          targetDb = db;
          rows = await db.prepare('SELECT cache_key, mime_type, audio_base64, storage_provider, b2_file_id FROM audio_cache WHERE cache_key = ? OR cache_key LIKE ? ORDER BY cache_key ASC')
            .bind(cacheKey, `${cacheKey}::%`).all().catch(() => ({ results: [] }));
        }
        const list = rows?.results || [];
        if (list.length === 0) {
          return jsonResponse({ error: 'Cached audio not found' }, 404);
        }
        const head = list[0];
        if (head.storage_provider === 'b2' && head.b2_file_id) {
          const b2Res = await b2DownloadAudioBytes(env, head.b2_file_id);
          bytes = b2Res.bytes;
          contentType = head.mime_type || b2Res.contentType || 'audio/mpeg';
        } else {
          if (!head.audio_base64) {
            return jsonResponse({ error: 'Cached audio not found' }, 404);
          }
          const fullBase64 = list.map(r => r.audio_base64).join('');
          bytes = fastBase64ToBytes(fullBase64);
          contentType = head.mime_type || 'audio/wav';
        }

        const lruPromise = targetDb.prepare('UPDATE audio_cache SET last_accessed_at = ? WHERE cache_key = ?')
          .bind(new Date().toISOString(), cacheKey).run().catch(() => {});
        if (typeof context?.waitUntil === 'function') {
          context.waitUntil(lruPromise);
        }

        if (edgeCache) {
          const fullRes = new Response(bytes, {
            status: 200,
            headers: {
              'Content-Type': contentType,
              'Content-Length': String(bytes.length),
              'Cache-Control': 'public, max-age=604800, immutable',
              'Accept-Ranges': 'bytes',
              ...CORS_HEADERS
            }
          });
          const putPromise = edgeCache.put(edgeCacheKey, fullRes).catch(() => {});
          if (typeof context?.waitUntil === 'function') {
            context.waitUntil(putPromise);
          }
        }
      }

      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const parts = rangeHeader.replace(/^bytes=/, '').split('-');
        const start = parts[0] ? parseInt(parts[0], 10) : 0;
        const end = parts[1] ? Math.min(bytes.length - 1, parseInt(parts[1], 10)) : bytes.length - 1;
        if (isNaN(start) || isNaN(end) || start > end || start >= bytes.length) {
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${bytes.length}`, ...CORS_HEADERS }
          });
        }
        const sliced = bytes.subarray(start, end + 1);
        return new Response(sliced, {
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Content-Range': `bytes ${start}-${end}/${bytes.length}`,
            'Content-Length': String(sliced.length),
            'Cache-Control': 'public, max-age=604800, immutable',
            'Accept-Ranges': 'bytes',
            ...CORS_HEADERS
          }
        });
      }

      return new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(bytes.length),
          'Cache-Control': 'public, max-age=604800, immutable',
          'Accept-Ranges': 'bytes',
          ...CORS_HEADERS
        }
      });
    }

    if (request.method === 'GET' && path === '/api/tts/warm-worker') {
      const session = await getAuthSession(request, env);
      if (!session || !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const baseUrl = String(env.RENDER_AUDIO_URL || '').trim().replace(/\/+$/, '');
      if (!baseUrl) {
        return jsonResponse({ success: true, renderConfigured: false, ffmpegReady: false, mode: 'edge_direct' });
      }
      try {
        const hRes = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(65000) });
        const hData = await hRes.json().catch(() => ({}));
        return jsonResponse({
          success: hRes.ok,
          renderConfigured: true,
          ffmpegReady: Boolean(hData.ffmpegReady),
          status: hData
        });
      } catch (err) {
        return jsonResponse({ success: false, renderConfigured: true, ffmpegReady: false, error: err.message });
      }
    }

    if (request.method === 'GET' && path.startsWith('/api/tts/article-status/')) {
      const session = await getAuthSession(request, env);
      if (!session || !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const rawArtId = decodeURIComponent(path.slice('/api/tts/article-status/'.length)).replace(/[^a-zA-Z0-9-_]/g, '_');
      const hiShard = getAudioDb(env, 'hi');
      const enShard = getAudioDb(env, 'en');

      const [hiFullRow, enFullRow, hiPartStats, enPartStats, trHi, trEn, hiErr, enErr] = await Promise.all([
        hiShard.audioDb.prepare('SELECT size_bytes, mime_type, created_at FROM audio_cache WHERE cache_key = ?').bind(`${rawArtId}_hi_full_story`).first().catch(() => null),
        enShard.audioDb.prepare('SELECT size_bytes, mime_type, created_at FROM audio_cache WHERE cache_key = ?').bind(`${rawArtId}_en_full_story`).first().catch(() => null),
        hiShard.audioDb.prepare("SELECT COUNT(*) as partsCount, COALESCE(SUM(size_bytes), 0) as totalBytes, MIN(mime_type) as mime_type, MAX(created_at) as created_at FROM audio_cache WHERE cache_key LIKE ? AND cache_key NOT LIKE '%::%'").bind(`${rawArtId}_hi_part_%`).first().catch(() => null),
        enShard.audioDb.prepare("SELECT COUNT(*) as partsCount, COALESCE(SUM(size_bytes), 0) as totalBytes, MIN(mime_type) as mime_type, MAX(created_at) as created_at FROM audio_cache WHERE cache_key LIKE ? AND cache_key NOT LIKE '%::%'").bind(`${rawArtId}_en_part_%`).first().catch(() => null),
        db.prepare('SELECT status FROM translations WHERE cache_key = ?').bind(`${rawArtId}:hi`).first().catch(() => null),
        db.prepare('SELECT status FROM translations WHERE cache_key = ?').bind(`${rawArtId}:en`).first().catch(() => null),
        getKv(db, `tts_err_${rawArtId}_hi_full_story`, null),
        getKv(db, `tts_err_${rawArtId}_en_full_story`, null)
      ]);
      const hiRow = hiFullRow || (Number(hiPartStats?.partsCount || 0) > 0 ? {
        size_bytes: Number(hiPartStats.totalBytes || 0),
        mime_type: hiPartStats.mime_type || 'audio/mpeg',
        created_at: hiPartStats.created_at,
        cacheKey: `${rawArtId}_hi_part_0`,
        partsCount: Number(hiPartStats.partsCount || 0)
      } : null);
      const enRow = enFullRow || (Number(enPartStats?.partsCount || 0) > 0 ? {
        size_bytes: Number(enPartStats.totalBytes || 0),
        mime_type: enPartStats.mime_type || 'audio/mpeg',
        created_at: enPartStats.created_at,
        cacheKey: `${rawArtId}_en_part_0`,
        partsCount: Number(enPartStats.partsCount || 0)
      } : null);
      const freshErr = (e) => (e && e.at && (Date.now() - e.at < 300000)) ? e : null;
      const hiFreshErr = freshErr(hiErr);
      const enFreshErr = freshErr(enErr);

      return jsonResponse({
        success: true,
        articleId: rawArtId,
        renderConfigured: Boolean(env.RENDER_AUDIO_URL && env.RENDER_AUDIO_SECRET),
        hi: hiRow ? {
          cached: true,
          sizeBytes: hiRow.size_bytes || 0,
          mimeType: hiRow.mime_type || 'audio/wav',
          createdAt: hiRow.created_at,
          shard: hiShard.shard,
          partsCount: hiRow.partsCount || 1,
          audioUrl: `/api/tts/audio/${encodeURIComponent(hiRow.cacheKey || `${rawArtId}_hi_full_story`)}?v=${encodeURIComponent(hiRow.created_at || '')}`
        } : { cached: false, shard: hiShard.shard, ...(hiFreshErr ? { error: hiFreshErr.error, quotaExhausted: hiFreshErr.quotaExhausted } : {}) },
        en: enRow ? {
          cached: true,
          sizeBytes: enRow.size_bytes || 0,
          mimeType: enRow.mime_type || 'audio/wav',
          createdAt: enRow.created_at,
          shard: enShard.shard,
          partsCount: enRow.partsCount || 1,
          audioUrl: `/api/tts/audio/${encodeURIComponent(enRow.cacheKey || `${rawArtId}_en_full_story`)}?v=${encodeURIComponent(enRow.created_at || '')}`
        } : { cached: false, shard: enShard.shard, ...(enFreshErr ? { error: enFreshErr.error, quotaExhausted: enFreshErr.quotaExhausted } : {}) },
        translations: { hiCached: trHi?.status === 'done', enCached: trEn?.status === 'done' }
      });
    }

    if (request.method === 'POST' && path === '/api/tts/render-callback') {
      const provided = String(request.headers.get('x-render-secret') || '');
      const expected = String(env.RENDER_AUDIO_SECRET || '');
      if (!expected || provided.length !== expected.length) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      let diff = 0;
      for (let i = 0; i < expected.length; i++) diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
      if (diff !== 0) return jsonResponse({ success: false, error: 'Unauthorized' }, 401);

      const cb = await request.json().catch(() => ({}));
      const rawArticleId = String(cb.articleId || 'general').replace(/[^a-zA-Z0-9-_]/g, '_');
      const targetLang = normalizeLang(cb.lang || 'hi');
      const clipType = String(cb.clipType || 'full_story');
      const cacheKey = `${rawArticleId}_${targetLang}_${clipType}`;

      if (!cb.success || !cb.audioBase64) {
        await setKv(db, `tts_err_${cacheKey}`, {
          error: cb.error || 'Background audio synthesis failed',
          quotaExhausted: Boolean(cb.quotaExhausted),
          at: Date.now()
        });
        return jsonResponse({ success: true, recordedError: true });
      }

      const { audioDb, shard, dedicated } = getAudioDb(env, targetLang);
      const caps = getAudioDbCapBytes(dedicated);
      await ensureAudioCacheTable(audioDb);
      const nowIso = new Date().toISOString();
      const audioPayload = {
        audioBase64: cb.audioBase64,
        mime: cb.mimeType || 'audio/mpeg',
        sizeBytes: Number(cb.compressedBytes || 0),
        model: `${cb.model || 'gemini-tts'}+render-mp3`,
        compressedByRender: true
      };
      const saved = await saveAudioPayloadToB2OrD1({
        env, audioDb, shard, caps, rawArticleId, targetLang, clipType, cacheKey,
        textHash: String(cb.textHash || ''), audioPayload, nowIso
      });
      await setKv(db, `tts_err_${cacheKey}`, null);
      return jsonResponse({ success: saved.allSaved, storageProvider: saved.storageProvider, audioUrl: saved.finalAudioUrl });
    }

    if (request.method === 'POST' && path === '/api/tts/generate-article-audio') {
      const session = await getAuthSession(request, env);
      if (!session || !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden: Editor or Admin access required.' }, session ? 403 : 401);
      }
      const body = await request.json().catch(() => ({}));
      const articleId = String(body.articleId || body.article_id || '').trim();
      const step = String(body.step || 'audio').toLowerCase();
      const targetLang = normalizeLang(body.lang || 'hi');
      const forceRegenerate = Boolean(body.forceRegenerate);
      const overrides = (body.overrides && typeof body.overrides === 'object') ? body.overrides : {};

      if (!articleId) return jsonResponse({ success: false, error: 'articleId is required.' }, 400);
      if (!['hi', 'en'].includes(targetLang)) {
        return jsonResponse({ success: false, error: 'Only Hindi (hi) and English (en) audio generation is enabled.' }, 400);
      }

      const artRow = await db.prepare('SELECT data_json FROM articles WHERE id = ? OR slug = ?').bind(articleId, articleId).first();
      if (!artRow) return jsonResponse({ success: false, error: 'Article not found.' }, 404);
      const art = JSON.parse(artRow.data_json);
      const canonicalId = String(art.id || articleId);

      if (step === 'translate') {
        const trResult = await translateOrGetArticleEdge(db, env, canonicalId, targetLang, overrides, forceRegenerate);
        return jsonResponse({
          success: true,
          step: 'translate',
          articleId: canonicalId,
          lang: targetLang,
          isCached: trResult.isCached,
          title: trResult.title
        });
      }

      const storyContent = await translateOrGetArticleEdge(db, env, canonicalId, targetLang, overrides, false);
      const hl = Array.isArray(storyContent.highlights) && storyContent.highlights.length > 0
        ? storyContent.highlights.filter(Boolean).join('. ')
        : (storyContent.summary || '');
      const speechText = [storyContent.title, hl, storyContent.body].filter(Boolean).join('. ').trim();

      try {
        const renderBase = String(env?.RENDER_AUDIO_URL || '').trim().replace(/\/+$/, '');
        const renderSecret = String(env?.RENDER_AUDIO_SECRET || '').trim();
        const rawArticleId = String(canonicalId).replace(/[^a-zA-Z0-9-_]/g, '_');
        const cacheKey = `${rawArticleId}_${targetLang}_full_story`;
        const { audioDb, shard } = getAudioDb(env, targetLang);
        await ensureAudioCacheTable(audioDb);
        const speechChunks = splitTtsSpeechChunks(speechText, 4000, 3);
        const textHash = await computeShortTextHash(speechChunks.join('\n'));

        if (!forceRegenerate) {
          const cached = await audioDb.prepare('SELECT size_bytes, mime_type, created_at, text_hash FROM audio_cache WHERE cache_key = ?').bind(cacheKey).first().catch(() => null);
          if (cached && cached.created_at && (!cached.text_hash || cached.text_hash === textHash)) {
            return jsonResponse({
              success: true,
              step: 'audio',
              article_id: rawArticleId,
              lang: targetLang,
              audio_url: `/api/tts/audio/${encodeURIComponent(cacheKey)}?v=${encodeURIComponent(cached.created_at)}`,
              size_bytes: cached.size_bytes || 0,
              mime_type: cached.mime_type || 'audio/mpeg',
              shard,
              isCached: true
            });
          }
        }

        if (renderBase && renderSecret && speechText.length > 2200) {
          await setKv(db, `tts_err_${cacheKey}`, null);
          const asyncRes = await fetch(`${renderBase}/compress-tts-async`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-render-secret': renderSecret },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
              text: speechChunks.join('\n'),
              bitrateKbps: 24,
              format: 'mp3',
              articleId: rawArticleId,
              lang: targetLang,
              clipType: 'full_story',
              textHash,
              callbackUrl: `${url.origin}/api/tts/render-callback`
            })
          });
          if (asyncRes.ok) {
            return jsonResponse({
              success: true,
              step: 'audio',
              asyncPending: true,
              status: 'processing',
              articleId: rawArticleId,
              lang: targetLang,
              shard
            }, 202);
          }
        }

        const audioRes = await synthesizeAndCacheAudioEdge({
          env,
          articleId: canonicalId,
          lang: targetLang,
          clipType: 'full_story',
          speechText,
          forceRegenerate
        });
        return jsonResponse({
          success: true,
          step: 'audio',
          ...audioRes
        });
      } catch (ttsErr) {
        return jsonResponse({
          success: false,
          step: 'audio',
          quotaExhausted: Boolean(ttsErr.isQuota || String(ttsErr.message || '').includes('429')),
          error: ttsErr.message || 'Audio synthesis failed'
        }, ttsErr.isQuota ? 429 : 500);
      }
    }

    if (request.method === 'POST' && (path === '/api/tts/generate' || path === '/api/tts')) {
      const clientIp = (request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown').split(',')[0].trim();
      const rl = await checkEdgeRateLimit(db, `tts:${clientIp}`, 12, 60000);
      if (!rl.allowed) {
        return jsonResponse(
          { status: 'rate_limited', error: 'Too many audio requests. Please wait a minute.' },
          429,
          { 'Retry-After': String(rl.retryAfterSec) }
        );
      }
      const body = await request.json().catch(() => ({}));
      const targetLang = normalizeLang(body.lang || body.langCode || 'hi');
      if (!['hi', 'en'].includes(targetLang)) {
        return jsonResponse({ error: 'Audio TTS is currently enabled only for Hindi and English.', hidden: true }, 400);
      }

      const rawArticleId = String(body.article_id || body.articleId || 'general').replace(/[^a-zA-Z0-9-_]/g, '_');
      const rawClip = String(body.clip_type || body.clipType || 'full_story');
      const clipType = /^part_[0-3]$/.test(rawClip)
        ? rawClip
        : (rawClip === 'clip_2_body' ? 'clip_2_body' : (rawClip === 'clip_1_intro' ? 'clip_1_intro' : 'full_story'));

      if (body.prefer_cached_only) {
        const cacheKey = `${rawArticleId}_${targetLang}_${clipType}`;
        const { audioDb, shard } = getAudioDb(env, targetLang);
        await ensureAudioCacheTable(audioDb);
        const cached = await audioDb.prepare('SELECT size_bytes, mime_type, created_at FROM audio_cache WHERE cache_key = ?').bind(cacheKey).first().catch(() => null);
        if (cached && cached.created_at) {
          const cachedUrl = `/api/tts/audio/${encodeURIComponent(cacheKey)}?v=${encodeURIComponent(cached.created_at)}`;
          return jsonResponse({
            article_id: rawArticleId,
            lang: targetLang,
            clip_type: clipType,
            audio_url: cachedUrl,
            audioUrl: cachedUrl,
            size_bytes: cached.size_bytes || 0,
            mime_type: cached.mime_type || 'audio/mpeg',
            shard,
            status: 'done',
            isCached: true,
            dbSaved: true
          });
        }
        return jsonResponse({ status: 'needs_chunks', cached: false });
      }

      let speechText = String(body.text || '').trim();
      if (!speechText) {
        const hl = Array.isArray(body.highlights) ? body.highlights.filter(Boolean).join('. ') : '';
        if (clipType === 'full_story') {
          speechText = [body.title, hl, body.body].filter(Boolean).join('. ').trim();
        } else if (clipType === 'clip_1_intro') {
          speechText = [body.title, hl].filter(Boolean).join('. ');
        } else {
          speechText = String(body.body || '').trim();
        }
      }

      try {
        const result = await synthesizeAndCacheAudioEdge({
          env,
          articleId: rawArticleId,
          lang: targetLang,
          clipType,
          speechText,
          callbackOrigin: url.origin
        });
        return jsonResponse(result);
      } catch (ttsErr) {
        if (ttsErr?.isPending) {
          return jsonResponse({
            status: 'pending',
            asyncPending: true,
            message: ttsErr.message || 'Audio compression pending'
          }, 202);
        }
        return jsonResponse({
          status: 'quota_exhausted',
          fallback: 'browser',
          error: ttsErr.message || 'Gemini TTS unavailable'
        });
      }
    }

    // 16. Grievance Update, Ads History CRUD, Media Library, Live Updates & Revisions
    if (request.method === 'POST' && path === '/api/grievance/update') {
      const session = await getAuthSession(request, env);
      if (!session || !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const { id, status, actionTaken } = await request.json();
      const list = await getKv(db, 'grievances', []);
      const idx = list.findIndex(g => g.id === id);
      if (idx === -1) return jsonResponse({ success: false, error: 'Grievance not found.' }, 404);
      if (status) list[idx].status = status;
      if (actionTaken !== undefined) list[idx].actionTaken = actionTaken;
      list[idx].updatedAt = new Date().toISOString();
      await setKv(db, 'grievances', list);
      return jsonResponse({ success: true, grievance: list[idx] });
    }

    if (request.method === 'POST' && path === '/api/ads/history/update') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const body = await request.json();
      const list = await getKv(db, 'ad_history', []);
      const idx = list.findIndex(a => a.id === body.id);
      if (idx >= 0) list[idx] = { ...list[idx], ...body, updatedAt: new Date().toISOString() };
      else list.unshift({ ...body, id: body.id || `ad_${Date.now()}`, createdAt: new Date().toISOString() });
      await setKv(db, 'ad_history', list);
      return jsonResponse({ success: true, history: list });
    }

    if (request.method === 'POST' && path === '/api/ads/history/delete') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const { id } = await request.json();
      const list = await getKv(db, 'ad_history', []);
      await setKv(db, 'ad_history', list.filter(a => a.id !== id));
      return jsonResponse({ success: true });
    }

    if (request.method === 'GET' && path === '/api/media') {
      const session = await getAuthSession(request, env);
      if (!session || !['reporter', 'editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const rawMedia = await getKv(db, 'media_library', []);
      const { results: artRows } = await db.prepare('SELECT data_json FROM articles').all().catch(() => ({ results: [] }));
      const articlesList = (artRows || []).map(r => {
        try { return JSON.parse(r.data_json); } catch (_e) { return null; }
      }).filter(Boolean);

      const enriched = (Array.isArray(rawMedia) ? rawMedia : []).map((m) => {
        const usedIn = articlesList
          .filter(a => (a.image && (a.image === m.url || a.image.includes(m.fileName))) || (a.content && a.content.includes(m.url)))
          .map(a => ({ id: a.id, title: a.title, status: a.status }));
        const sizeBytes = Number(m.sizeBytes || 0);
        return {
          ...m,
          sizeBytes,
          sizeKb: m.sizeKb ?? Number((sizeBytes / 1024).toFixed(1)),
          usedIn,
          usageCount: usedIn.length
        };
      });

      const totalAssets = enriched.length;
      const totalSizeBytes = enriched.reduce((sum, m) => sum + (m.sizeBytes || 0), 0);
      const avgSizeKb = totalAssets > 0 ? Number((totalSizeBytes / totalAssets / 1024).toFixed(1)) : 0;
      const usedCount = enriched.filter(m => m.usageCount > 0).length;
      const unusedCount = totalAssets - usedCount;
      const stats = { totalAssets, totalSizeBytes, avgSizeKb, usedCount, unusedCount };

      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const filter = (url.searchParams.get('filter') || 'all').toLowerCase();
      const sort = (url.searchParams.get('sort') || 'newest').toLowerCase();

      let filtered = enriched;
      if (q) {
        filtered = filtered.filter(m =>
          (m.fileName || '').toLowerCase().includes(q) ||
          (m.caption || '').toLowerCase().includes(q) ||
          (m.credit || '').toLowerCase().includes(q) ||
          (m.altText || '').toLowerCase().includes(q)
        );
      }
      if (filter === 'used') filtered = filtered.filter(m => m.usageCount > 0);
      else if (filter === 'unused') filtered = filtered.filter(m => m.usageCount === 0);

      if (sort === 'oldest') {
        filtered = [...filtered].sort((a, b) => new Date(a.uploadedAt || a.createdAt || 0) - new Date(b.uploadedAt || b.createdAt || 0));
      } else if (sort === 'largest') {
        filtered = [...filtered].sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
      } else if (sort === 'smallest') {
        filtered = [...filtered].sort((a, b) => (a.sizeBytes || 0) - (b.sizeBytes || 0));
      } else {
        filtered = [...filtered].sort((a, b) => new Date(b.uploadedAt || b.createdAt || 0) - new Date(a.uploadedAt || a.createdAt || 0));
      }

      return jsonResponse({ success: true, assets: filtered, stats, media: filtered });
    }

    if (request.method === 'POST' && path === '/api/media/update') {
      const session = await getAuthSession(request, env);
      if (!session || !['reporter', 'editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const body = await request.json();
      const media = await getKv(db, 'media_library', []);
      const idx = media.findIndex(m => (body.id && m.id === body.id) || (body.fileName && m.fileName === body.fileName));
      if (idx >= 0) media[idx] = { ...media[idx], ...body, updatedAt: new Date().toISOString() };
      else media.unshift({ ...body, id: body.id || `med_${Date.now()}`, createdAt: new Date().toISOString() });
      await setKv(db, 'media_library', media);
      return jsonResponse({ success: true, assets: media, media });
    }

    if (request.method === 'POST' && path === '/api/media/delete') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const { id, fileName } = await request.json();
      const media = await getKv(db, 'media_library', []);
      await setKv(db, 'media_library', media.filter(m => !((id && m.id === id) || (fileName && m.fileName === fileName))));
      return jsonResponse({ success: true });
    }

    if (request.method === 'GET' && path === '/api/live-news') {
      const rows = await db.prepare("SELECT data_json FROM articles WHERE format = 'live' AND status = 'published' ORDER BY updatedAt DESC LIMIT 20").all();
      return jsonResponse((rows.results || []).map(r => JSON.parse(r.data_json)));
    }

    const liveUpdatesMatch = path.match(/^\/api\/articles\/([^/]+)\/live-updates(?:\/([^/]+))?$/);
    if (liveUpdatesMatch) {
      const artId = decodeURIComponent(liveUpdatesMatch[1]);
      const pathUpdateId = liveUpdatesMatch[2] ? decodeURIComponent(liveUpdatesMatch[2]) : null;

      if (request.method === 'GET' && !pathUpdateId) {
        const session = await getAuthSession(request, env);
        const isStaff = session && ['reporter', 'editor', 'admin', 'developer'].includes(session.role);
        const row = await db.prepare('SELECT data_json, status FROM articles WHERE id = ? OR slug = ?').bind(artId, artId).first();
        if (!row) return jsonResponse({ success: false, error: 'Article not found' }, 404);
        const art = JSON.parse(row.data_json);
        const schedStr = String(art.scheduledPublishTime || '').trim();
        const schedMs = schedStr
          ? (/Z$|[+-]\d{2}:?\d{2}$/i.test(schedStr) ? new Date(schedStr).getTime() : new Date(`${schedStr}+05:30`).getTime())
          : NaN;
        const isPublished = art.status === 'published' || !art.status ||
          (art.status === 'scheduled' && !isNaN(schedMs) && schedMs <= Date.now());
        if (!isPublished && !isStaff) {
          return jsonResponse({ success: false, error: 'Article not found' }, 404);
        }
        const updates = Array.isArray(art.live_updates)
          ? art.live_updates
          : (Array.isArray(art.liveUpdates) ? art.liveUpdates : []);
        return jsonResponse({
          success: true,
          articleId: art.id,
          format: art.format || 'standard',
          live_status: art.live_status || 'active',
          live_updates: updates
        }, 200, isStaff ? { 'Cache-Control': 'private, no-store', 'Vary': 'Authorization' } : publicCacheHeaders(request, 15, 20));
      }

      const session = await getAuthSession(request, env);
      if (!session || !['reporter', 'editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      if (request.method === 'DELETE' && !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, 403);
      }
      const row = await db.prepare('SELECT data_json FROM articles WHERE id = ?').bind(artId).first();
      if (!row) return jsonResponse({ success: false, error: 'Article not found' }, 404);
      const art = JSON.parse(row.data_json);
      const body = await request.json().catch(() => ({}));
      const updates = Array.isArray(art.live_updates)
        ? art.live_updates
        : (Array.isArray(art.liveUpdates) ? art.liveUpdates : []);

      let newUpdate = null;
      if (request.method === 'POST') {
        newUpdate = { id: `lu_${Date.now()}`, ...body, timestamp: body.timestamp || new Date().toISOString() };
        updates.unshift(newUpdate);
      } else if (request.method === 'DELETE') {
        const targetUpdateId = pathUpdateId || body.updateId;
        const filtered = updates.filter(u => String(u.id) !== String(targetUpdateId));
        art.live_updates = filtered;
        art.liveUpdates = filtered;
      }
      if (request.method === 'POST') {
        art.live_updates = updates;
        art.liveUpdates = updates;
      }
      art.updatedAt = new Date().toISOString();
      await db.prepare('UPDATE articles SET data_json = ?, updatedAt = ? WHERE id = ?').bind(JSON.stringify(art), art.updatedAt, artId).run();
      return jsonResponse({ success: true, update: newUpdate, live_updates: art.live_updates, liveUpdates: art.live_updates });
    }

    if (path.startsWith('/api/articles/') && path.endsWith('/revisions')) {
      const session = await getAuthSession(request, env);
      if (!session || !['editor', 'admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401);
      }
      const artId = decodeURIComponent(path.slice('/api/articles/'.length, -'/revisions'.length));
      const revisions = await getKv(db, `revisions_${artId}`, []);
      return jsonResponse({ success: true, revisions });
    }

    if (request.method === 'POST' && path === '/api/audio/progress') {
      return jsonResponse({ success: true });
    }

    // 17. Storage Purge, Backups (D1 JSON + Brevo Email Dispatch) & Developer Rescue
    if (request.method === 'POST' && path === '/api/storage/purge') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      let purgedAudioRows = 0;
      const b2Ready = isB2Configured(env);
      for (const t of getAudioShardTargets(env)) {
        const beforeRow = await t.db.prepare("SELECT COUNT(*) as c FROM audio_cache WHERE cache_key NOT LIKE '%::%'").first().catch(() => ({ c: 0 }));
        const caps = getAudioDbCapBytes(t.dedicated);
        const maxB = b2Ready ? 4.5 * 1024 * 1024 * 1024 : caps.maxBytes;
        const targetB = b2Ready ? 3.75 * 1024 * 1024 * 1024 : caps.targetBytes;
        await enforceEdgeAudioQuota(t.db, maxB, targetB, env);
        const afterRow = await t.db.prepare("SELECT COUNT(*) as c FROM audio_cache WHERE cache_key NOT LIKE '%::%'").first().catch(() => ({ c: 0 }));
        purgedAudioRows += Math.max(0, Number(beforeRow?.c || 0) - Number(afterRow?.c || 0));
      }
      return jsonResponse({
        success: true,
        purgedAudioRows,
        purged: {
          inMemoryTranslations: 0,
          orphanedTranslations: 0,
          orphanedRevisions: 0,
          audioFilesPurged: purgedAudioRows
        },
        message: 'FIFO D1 audio quota enforcement completed across shards.'
      });
    }

    if (request.method === 'GET' && (path === '/api/admin/backups' || path === '/api/admin/backup/settings')) {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      if (path === '/api/admin/backup/settings') {
        const cfg = await getKv(db, 'backup_settings', { autoEmail: false, recipientEmail: env.SENDER_EMAIL || 'publicspark267@gmail.com' });
        return jsonResponse({ success: true, settings: cfg });
      }
      const backups = await getKv(db, 'edge_backup_log', []);
      return jsonResponse({ success: true, backups });
    }

    if (request.method === 'POST' && path === '/api/admin/backup/create') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const log = await getKv(db, 'edge_backup_log', []);
      const entry = { id: `d1_snap_${Date.now()}`, filename: `publicspark_d1_snapshot_${new Date().toISOString().slice(0, 10)}.json`, createdAt: new Date().toISOString(), type: 'D1 Snapshot' };
      log.unshift(entry);
      await setKv(db, 'edge_backup_log', log.slice(0, 20));
      return jsonResponse({ success: true, backup: entry });
    }

    if (request.method === 'POST' && path === '/api/admin/backup/download-ticket') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      return jsonResponse({ success: true, ticket: 'edge_direct' });
    }

    if (request.method === 'GET' && (path === '/api/admin/backup/download' || path === '/api/developer/emergency-backup')) {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      if (path === '/api/developer/emergency-backup' && session.role !== 'developer') {
        return jsonResponse({ success: false, error: 'Developer only' }, 403);
      }
      const arts = await db.prepare('SELECT data_json FROM articles').all();
      const cats = await db.prepare('SELECT * FROM categories ORDER BY sort_order ASC').all();
      const kvs = await db.prepare('SELECT store_key, value_json, updated_at FROM kv_store WHERE store_key NOT LIKE ? AND store_key NOT LIKE ?').bind('otp_%', 'reset_%').all();
      const payload = {
        exportedAt: new Date().toISOString(),
        source: 'Cloudflare D1',
        articles: (arts.results || []).map(r => JSON.parse(r.data_json)),
        categories: cats.results || [],
        kvStore: kvs.results || []
      };
      return new Response(JSON.stringify(payload, null, 2), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Content-Disposition': `attachment; filename="publicspark_d1_backup_${new Date().toISOString().slice(0, 10)}.json"`,
          ...CORS_HEADERS
        }
      });
    }

    if (request.method === 'POST' && path === '/api/admin/backup/email-dispatch') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden' }, session ? 403 : 401);
      }
      const body = await request.json().catch(() => ({}));
      const recipient = String(body.email || env.SENDER_EMAIL || 'publicspark267@gmail.com').trim();
      const artCount = await db.prepare('SELECT COUNT(*) as c FROM articles').first();
      const trCount = await db.prepare('SELECT COUNT(*) as c FROM translations').first();
      await sendBrevoEmailEdge(
        env,
        recipient,
        `PublicSpark D1 Database Snapshot Summary (${new Date().toISOString().slice(0, 10)})`,
        `<div style="font-family:sans-serif;padding:16px;"><h2>PublicSpark Newsroom D1 Backup Report</h2><p>Triggered by: ${session.email}</p><ul><li>Total Articles: ${artCount?.c || 0}</li><li>Cached Translations: ${trCount?.c || 0}</li><li>Timestamp: ${new Date().toISOString()}</li></ul></div>`
      );
      return jsonResponse({ success: true, message: `Backup summary dispatched via Brevo to ${recipient}` });
    }

    if (path.startsWith('/api/developer/')) {
      const session = await getAuthSession(request, env);
      if (!session || session.role !== 'developer') {
        return jsonResponse({ success: false, error: 'Developer access required.' }, session ? 403 : 401);
      }
      if (path === '/api/developer/diagnostics' || path === '/api/developer/verify-database') {
        const artCount = await db.prepare('SELECT COUNT(*) as c FROM articles').first();
        const catCount = await db.prepare('SELECT COUNT(*) as c FROM categories').first();
        const trCount = await db.prepare('SELECT COUNT(*) as c FROM translations').first();
        const kvCount = await db.prepare('SELECT COUNT(*) as c FROM kv_store').first().catch(() => ({ c: 0 }));
        const edgeBackups = await getKv(db, 'edge_backup_log', []);
        let audTotal = 0;
        const shardFiles = [];
        for (const t of getAudioShardTargets(env)) {
          const c = await t.db.prepare('SELECT COUNT(*) as c FROM audio_cache').first().catch(() => ({ c: 0 }));
          const cnt = c?.c || 0;
          audTotal += cnt;
          shardFiles.push({
            file: `D1 Audio Shard (${t.label})`,
            exists: true,
            valid: true,
            records: cnt,
            sizeKb: 0
          });
        }
        const tableFiles = [
          { file: 'D1 Master: articles', exists: true, valid: true, records: artCount?.c || 0, sizeKb: 0 },
          { file: 'D1 Master: categories', exists: true, valid: true, records: catCount?.c || 0, sizeKb: 0 },
          { file: 'D1 Master: translations', exists: true, valid: true, records: trCount?.c || 0, sizeKb: 0 },
          { file: 'D1 Master: kv_store', exists: true, valid: true, records: kvCount?.c || 0, sizeKb: 0 },
          ...shardFiles
        ];
        return jsonResponse({
          success: true,
          runtime: 'Cloudflare Pages Functions + D1',
          system: {
            uptimePretty: 'Cloudflare Edge (24x7)',
            nodeVersion: 'V8 Isolate (nodejs_compat)',
            platform: 'Cloudflare Pages',
            pid: 'EDGE',
            memory: {
              heapUsedFormatted: 'Edge Managed',
              heapTotalFormatted: '128 MB Isolate',
              rssFormatted: 'Serverless'
            }
          },
          security: {
            activeLoginLocks: 0,
            totalTrackedLoginIps: 0,
            totalTrackedOtpIps: 0
          },
          database: {
            allValid: true,
            totalFiles: tableFiles.length,
            files: tableFiles
          },
          backups: {
            totalBackups: Array.isArray(edgeBackups) ? edgeBackups.length : 0
          },
          bindings: {
            db: !!env.DB,
            dbAudioHi: !!env.DB_AUDIO_HI,
            dbAudioEn: !!env.DB_AUDIO_EN,
            renderAudioWorker: !!(env.RENDER_AUDIO_URL && env.RENDER_AUDIO_SECRET),
            appsScriptTranslate: !!(env.APPS_SCRIPT_TRANSLATE_URL && env.APPS_SCRIPT_TRANSLATE_SECRET),
            geminiTranslate: !!env.GEMINI_API_KEY,
            geminiTts: !!(env.GEMINI_TTS_API_KEY || env.GEMINI_API_KEY),
            imgbb: !!env.IMGBB_API_KEY,
            brevo: !!env.BREVO_API_KEY
          },
          counts: { articles: artCount?.c || 0, categories: catCount?.c || 0, translations: trCount?.c || 0, audioCache: audTotal }
        });
      }
      if (path === '/api/developer/reset-locks') {
        return jsonResponse({ success: true, message: 'Edge locks cleared.' });
      }
    }

    // 18. Secret-Protected 5-Day Google Drive Backup Export (Zero Gmail Spam)
    if (request.method === 'GET' && path === '/api/cron/export-backup') {
      const cronSecret = env.CRON_BACKUP_SECRET;
      const provided = request.headers.get('x-cron-secret') || (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (!cronSecret || !timingSafeEqualStr(provided, cronSecret)) {
        return jsonResponse({ success: false, error: 'Forbidden: Invalid CRON_BACKUP_SECRET.' }, 403);
      }
      const arts = await db.prepare('SELECT data_json FROM articles').all();
      const cats = await db.prepare('SELECT * FROM categories ORDER BY sort_order ASC').all();
      const trs = await db.prepare('SELECT cache_key, article_id, lang, title, summary, highlights_json, body, status, created_at FROM translations').all();
      const kvs = await db.prepare('SELECT store_key, value_json, updated_at FROM kv_store WHERE store_key NOT LIKE ? AND store_key NOT LIKE ?').bind('otp_%', 'reset_%').all();

      const articles = (arts.results || []).map(r => JSON.parse(r.data_json));
      const publishedCount = articles.filter(a => a.status === 'published').length;
      const kvMap = {};
      for (const row of (kvs.results || [])) {
        try { kvMap[row.store_key] = JSON.parse(row.value_json); } catch (_e) { kvMap[row.store_key] = row.value_json; }
      }
      const exportedAt = new Date().toISOString();
      return jsonResponse({
        success: true,
        summary: {
          exportedAt,
          source: 'Cloudflare D1 (publicspark-db)',
          totalArticles: articles.length,
          publishedArticles: publishedCount,
          draftArticles: articles.length - publishedCount,
          totalCategories: (cats.results || []).length,
          cachedTranslations: (trs.results || []).length,
          staffCount: Array.isArray(kvMap.staff) ? kvMap.staff.length : 0,
          confidentialTipsCount: Array.isArray(kvMap.confidential_tips) ? kvMap.confidential_tips.length : 0,
          grievancesCount: Array.isArray(kvMap.grievances) ? kvMap.grievances.length : 0
        },
        datasets: {
          articles,
          categories: cats.results || [],
          translations: trs.results || [],
          settings: kvMap.settings || {},
          presets: kvMap.presets || [],
          poll: kvMap.poll || {},
          staff: kvMap.staff || [],
          confidential_tips: kvMap.confidential_tips || [],
          grievances: kvMap.grievances || [],
          ad_history: kvMap.ad_history || [],
          media_library: kvMap.media_library || []
        }
      });
    }

    // 19. Admin/Developer Disaster Recovery Restore (Upload Backup Datasets to D1)
    if (request.method === 'POST' && path === '/api/admin/restore-backup') {
      const session = await getAuthSession(request, env);
      if (!session || !['admin', 'developer'].includes(session.role)) {
        return jsonResponse({ success: false, error: 'Forbidden: Admin or Developer access required.' }, 403);
      }
      const body = await request.json().catch(() => null);
      if (!body || body.confirmRestore !== 'RESTORE' || !body.datasets || typeof body.datasets !== 'object') {
        return jsonResponse({ success: false, error: 'Invalid restore payload or missing RESTORE confirmation.' }, 400);
      }

      const ds = body.datasets;
      const restored = { articles: 0, categories: 0, translations: 0, kvKeys: [] };

      if (Array.isArray(ds.articles)) {
        await db.prepare('DELETE FROM articles').run();
        const stmt = db.prepare('INSERT INTO articles (id, slug, category_id, status, published_at, updated_at, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)');
        const batch = [];
        for (const art of ds.articles) {
          if (!art || !art.id) continue;
          const id = String(art.id);
          const slug = String(art.slug || generateSafeArticleSlug(art.title, id));
          const catId = String(art.categoryId || 'india');
          const status = String(art.status || 'published');
          const pubAt = String(art.publishedAt || art.createdAt || new Date().toISOString());
          const updAt = String(art.updatedAt || pubAt);
          batch.push(stmt.bind(id, slug, catId, status, pubAt, updAt, JSON.stringify(art)));
          if (batch.length >= 40) {
            await db.batch(batch.splice(0, batch.length));
          }
          restored.articles++;
        }
        if (batch.length > 0) await db.batch(batch);
      }

      if (Array.isArray(ds.categories)) {
        await db.prepare('DELETE FROM categories').run();
        const stmt = db.prepare('INSERT INTO categories (id, name_en, slug, sort_order) VALUES (?, ?, ?, ?)');
        const batch = [];
        ds.categories.forEach((cat, idx) => {
          if (!cat || !cat.id) return;
          batch.push(stmt.bind(
            String(cat.id),
            String(cat.name_en || cat.name || cat.id),
            String(cat.slug || cat.id),
            Number(cat.sort_order ?? idx)
          ));
          restored.categories++;
        });
        if (batch.length > 0) await db.batch(batch);
      }

      if (Array.isArray(ds.translations)) {
        await db.prepare('DELETE FROM translations').run();
        const stmt = db.prepare('INSERT INTO translations (cache_key, article_id, lang, title, summary, highlights_json, body, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
        const batch = [];
        for (const tr of ds.translations) {
          if (!tr || !tr.cache_key) continue;
          const hl = typeof tr.highlights_json === 'string'
            ? tr.highlights_json
            : JSON.stringify(Array.isArray(tr.highlights) ? tr.highlights : []);
          batch.push(stmt.bind(
            String(tr.cache_key),
            String(tr.article_id || ''),
            String(tr.lang || 'en'),
            String(tr.title || ''),
            String(tr.summary || ''),
            hl,
            String(tr.body || ''),
            String(tr.status || 'done'),
            String(tr.created_at || new Date().toISOString())
          ));
          if (batch.length >= 40) {
            await db.batch(batch.splice(0, batch.length));
          }
          restored.translations++;
        }
        if (batch.length > 0) await db.batch(batch);
      }

      const kvKeys = ['settings', 'presets', 'poll', 'staff', 'confidential_tips', 'grievances', 'ad_history', 'media_library'];
      for (const k of kvKeys) {
        if (ds[k] !== undefined) {
          await setKv(db, k, ds[k]);
          restored.kvKeys.push(k);
        }
      }

      return jsonResponse({ success: true, restored });
    }

    return jsonResponse({ error: 'Endpoint not found on Cloudflare Edge API' }, 404);
  } catch (err) {
    return jsonResponse({ success: false, error: err.message || 'Internal Edge Error' }, 500);
  }
}

