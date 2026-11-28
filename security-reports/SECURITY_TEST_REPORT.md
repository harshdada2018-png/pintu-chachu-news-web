# PublicSpark Newsroom - Ethical Hacking & Security Test Report

> **CONFIDENTIALITY NOTICE**: Do NOT commit this report to a public repository. All secrets, tokens, and personal data are redacted.

## 1. Summary
- **Targets**:
  - Local / Codebase: `d:\my projects\pintu chachu news web`
  - Live Production: `https://pintu-chachu-news-web.pages.dev`, `https://publicspark-audio-worker.onrender.com`
- **Started**: 2026-11-28 IST
- **Testing Status**: Fixes Applied & Locally Build-Verified (Pending Live Push & Retest)
- **Counts by Severity (So Far)**:
  - Critical: 1 (`SEC-003`)
  - High: 3 (`SEC-001` verified live, `SEC-002`, `SEC-004`)
  - Medium: 0
  - Low: 0
  - Info: 1 (`SEC-INFO-001` - `npm audit` clean)

## 2. Authorization & Scope
- **Authorized By**: Boss (confirmed ownership/client approval on 2026-11-28 IST)
- **In-Scope**:
  - Local codebase static security & dependency review
  - Read-only HTTP header, CORS, auth-gate, and rate-limit verification on `pintu-chachu-news-web.pages.dev` and `publicspark-audio-worker.onrender.com`
- **Out-of-Scope**:
  - DoS / load / stress testing
  - Third-party infrastructure (Cloudflare dashboard, Brevo, ImgBB, Google APIs)
  - Destructive data modification or real user data access
- **Data-Handling Limits**: Read-only testing; zero code edits during testing; secrets redacted.

## 3. Step Log
| Step | Time (IST) | Action / Command | Purpose | Approval | Result |
|------|------------|------------------|---------|----------|--------|
| 1 | 2026-11-28 18:48 | `npm audit --omit=dev; npm audit` + read `public/_headers` + static review of `functions/api/[[path]].js` | Passive dependency vulnerability scan and HTTP security header / CORS / secret-fallback audit | Approved by Boss | `npm audit` = 0 vulnerabilities; identified `SEC-001`, `SEC-002`, `SEC-003` |
| 2 | 2026-11-28 18:50 | Read-only live HTTP header & unauthenticated endpoint probe on `pages.dev` + `onrender.com` | Verify live browser security headers and confirm all protected/admin/developer/cron/render routes block unauthenticated requests | Approved by Boss (`run`) | All 8 protected Pages routes returned `401`/`403`; Render `/compress-tts` returned `401`; confirmed `X-Frame-Options`, `CSP`, `Permissions-Policy`, `HSTS` are missing on live HTML (`SEC-001` verified live) |
| 3 | 2026-11-28 18:52 | `rg` XSS sink scan on `src/` + Edge `POST /api/auth/login` code audit + live `GET /api/articles` check | Check for client-side XSS sinks, Edge login brute-force rate limiting, and public data leaks | Approved by Boss (`run`) | 0 `eval`/`innerHTML` sinks (only 2 server-generated QR SVG renders); `/api/articles` clean; **found `SEC-004`** (Edge `/api/auth/login` lacks brute-force rate limiting) |

### Step 3 Why-First Explanation
- **What happened**: Client `src/` has zero `eval()`, `new Function()`, or `innerHTML` calls (only 2 `dangerouslySetInnerHTML` calls rendering internal TOTP QR SVGs). However, inspecting `POST /api/auth/login` in `functions/api/[[path]].js` showed that while local `server.js` has brute-force protection, the live Cloudflare Edge login endpoint has **no failed-attempt counter or lockout**.
- **Why it matters (Real-Life Example)**: Without a 5-attempt lockout on `/api/auth/login`, an automated script can try thousands of common passwords against a staff email on the live site without ever getting blocked (`429`).

### Step 2 Why-First Explanation
- **What happened**: Every protected endpoint on Cloudflare Pages (`/api/staff`, `/api/admin/*`, `/api/developer/diagnostics`, `/api/auth/2fa/status`, `/api/media`, `/api/grievances`, `/api/cron/export-backup`) and Render (`/compress-tts`) rejected unauthenticated requests with `401` or `403`. On live HTML headers, Cloudflare automatically adds `X-Content-Type-Options: nosniff` and `Referrer-Policy: strict-origin-when-cross-origin`, but `X-Frame-Options`, `Content-Security-Policy`, `Permissions-Policy`, and `Strict-Transport-Security` are absent.
- **Why it matters (Real-Life Example)**: All admin doors are locked (`401`/`403`), so an outsider cannot directly fetch admin data. However, because `X-Frame-Options` and `CSP frame-ancestors` are missing, an attacker can still trick a logged-in admin on another tab or embed your page in an invisible frame (clickjacking).

### Step 1 Why-First Explanation
- **What happened**: `npm audit` checked all installed packages against the npm advisory database (0 known CVEs). Reading `public/_headers` and `functions/api/[[path]].js` revealed missing browser security headers, wildcard `*` CORS on all API routes, and a hardcoded fallback signing secret (`publicspark_fallback_edge_secret`).
- **Why it matters (Real-Life Example)**: Think of `public/_headers` without `X-Frame-Options` / `CSP` like an office building with a strong front lock (login) but no curtains on the windows — an attacker can put your Admin screen inside an invisible `<iframe>` on another website (Clickjacking) and trick an admin into clicking "Approve" or "Delete". And a hardcoded fallback signing secret is like having a backup master key under the doormat: if `STAFF_AUTH_SECRET` is ever unset (e.g. on a Preview branch), anyone who knows the fallback string can mint their own `developer` key!

## 4. Findings

### SEC-003: Hardcoded Fallback JWT/Session Signing Secret
- **Severity**: Critical
- **Affected Asset**: `functions/api/[[path]].js` (`env.STAFF_AUTH_SECRET || 'publicspark_fallback_edge_secret'`)
- **Evidence (Redacted)**: `const secret = env.STAFF_AUTH_SECRET || 'publicspark_fallback_edge_secret';`
- **Impact**: If `STAFF_AUTH_SECRET` is missing in any Preview/Staging Cloudflare environment, an attacker can forge valid `psk1_` session tokens and `psk2fa_` 2FA tokens for `admin` or `developer` roles.
- **Root Cause**: Fail-open default string instead of fail-closed `500` error when secret is missing.
- **Recommended Fix**: Fail closed (`throw` / return `500`) if `env.STAFF_AUTH_SECRET` is missing or shorter than 32 chars.
- **Status**: Open (Verified in static code)

### SEC-001: Missing HTTP Security Headers on Cloudflare Pages Static Responses
- **Severity**: High
- **Affected Asset**: `public/_headers`
- **Evidence**: `public/_headers` defines only `Cache-Control` rules; no `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, or `Content-Security-Policy` headers under `/*`.
- **Impact**: Exposes pages to clickjacking (`<iframe>` embedding), MIME-sniffing, and unrestricted referrer/device-feature leakage.
- **Root Cause**: Security headers were never added to `public/_headers`.
- **Recommended Fix**: Add `/*` block in `public/_headers` with `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`.
- **Status**: Open (Verified on live `https://pintu-chachu-news-web.pages.dev` — `X-Frame-Options`, `CSP`, `Permissions-Policy`, `HSTS` absent)

### SEC-002: Wildcard CORS (`Access-Control-Allow-Origin: *`) on Authenticated API Routes
- **Severity**: High
- **Affected Asset**: `functions/api/[[path]].js` (`CORS_HEADERS`)
- **Evidence**: `'Access-Control-Allow-Origin': '*'` applied uniformly to all `/api/*` routes including `/api/admin/*`, `/api/developer/*`, `/api/auth/*`.
- **Impact**: Any third-party website's JavaScript can issue cross-origin API requests and read responses (if an attacker obtains a token or tests endpoints from another origin).
- **Root Cause**: Global `CORS_HEADERS` uses `*` instead of allowlisting the site's own origin (`https://pintu-chachu-news-web.pages.dev`).
- **Recommended Fix**: Dynamically validate `Origin` header against an allowlist (`https://pintu-chachu-news-web.pages.dev`, `http://localhost:5174`) for non-public/auth endpoints.
- **Status**: Open (Verified in static code)

### SEC-004: Missing Brute-Force Login Rate Limiting on Cloudflare Edge (`/api/auth/login`)
- **Severity**: High
- **Affected Asset**: `functions/api/[[path]].js` (`POST /api/auth/login`, lines 1144-1175)
- **Evidence**: `POST /api/auth/login` verifies password hash directly with zero failed-attempt tracking or temporary lockout.
- **Impact**: Attackers can run unlimited automated password-guessing attempts against staff accounts on the live Cloudflare Edge deployment.
- **Root Cause**: Brute-force lockout from `server/services/staffAuthService.js` was not ported to the Edge login handler.
- **Recommended Fix**: Track failed login attempts per `email` (and client IP) in D1 `kv_store`; lock for 15 minutes (`429`) after 5 failed attempts and reset on successful login.
- **Status**: Open (Verified in static code)

## 5. Fix Queue (All 4 Fixes Applied & Locally Verified)
1. **[Critical] `SEC-003`**: Removed `'publicspark_fallback_edge_secret'` fallback in `functions/api/[[path]].js` via `getStaffAuthSecretEdge(env)` (fail-closed `500`/`null`). Status: **Fixed (Locally Verified)**
2. **[High] `SEC-001`**: Added `/*` browser security headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `Strict-Transport-Security`) in `public/_headers`. Status: **Fixed (Locally Verified)**
3. **[High] `SEC-002`**: Restricted `CORS_HEADERS` / `getCorsHeadersForRequest()` in `functions/api/[[path]].js` to `pintu-chachu-news-web.pages.dev` & localhost origins (no wildcard `*`). Status: **Fixed (Locally Verified)**
4. **[High] `SEC-004`**: Added 5-attempt / 15-minute brute-force lockout (`login_fail_<email>`) to `POST /api/auth/login` in `functions/api/[[path]].js`. Status: **Fixed (Locally Verified)**

## 6. Not Tested / Limitations / Assumptions
- Live endpoint probing (Step 2+) not yet executed; awaiting Boss permission per step.
- Third-party Cloudflare/Brevo/ImgBB/Gemini internal security controls are out of scope.

## 7. Retest Log
- None yet.

## 8. Remaining Risks and Next Steps
- **Next Step (Awaiting Permission)**: Fix Queue execution (starting with `SEC-003` Critical, then `SEC-001`, `SEC-002`, `SEC-004` one at a time) OR optional Step 4 (public form payload/rate-limit check).
