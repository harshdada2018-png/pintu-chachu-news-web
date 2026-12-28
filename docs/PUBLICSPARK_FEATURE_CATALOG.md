# PublicSpark Newsroom Platform — Complete Feature & Packaging Catalog

> **Purpose:** Complete inventory of all implemented features in PublicSpark so you can package, customize, and sell the platform in modular tiers or add-ons to different newsroom clients.
> **Verified Against Codebase:** `src/components/`, `functions/api/[[path]].js`, `render-audio-worker/`, `server/`, `cloudflare/`, `project-planning/CHECKLIST.md`

---

## 1. Suggested Commercial Packaging (Modular Rate Structure)

You can sell this platform as a **Base Newsroom Package** plus **Paid Add-On Modules** (fill in your own pricing per client):

| Package / Add-On | Target Client | Key Modules Included | Suggested Rate Slot |
| :--- | :--- | :--- | :--- |
| **Tier 1: Starter Regional Portal** | Local / District News Portals, Solo Journalists | Broadsheet Frontend, Article CRUD, Dynamic Categories, Search, Bookmarks, WhatsApp Share, SEO/RSS/Sitemaps, Basic Admin & Editor Desk | `[Your Base Price]` |
| **Tier 2: Pro Multi-Role Newsroom** | Growing Digital Media Houses & Agencies | Everything in Tier 1 + Multi-Role RBAC (Admin/Editor/Reporter), Brevo Email OTP + 2FA, Revision History & Rollback, Scheduled Publishing, Live Breaking Timeline, Media Library + ImgBB CDN, 6-Slot Ad & Sponsor Engine, IT Rules 2021 Grievance Desk | `[Your Pro Price]` |
| **Tier 3: Sovereign AI & Cloud Edition** | State/National Portals & High-Traffic Brands | Everything in Tier 2 + 19-Language Gemini AI Translation + D1 Caching, Hindi/English Neural Audio Storytelling (Render FFmpeg 24kbps MP3 + Backblaze B2 + Cloudflare CDN), Anonymous Whistleblower Tip Desk, 5-Day Automated Google Drive Backup + 1-Click Web Restore, Developer Stealth Rescue Portal | `[Your Enterprise Price]` |

---

## 2. Complete Verified Feature List (Module by Module)

### Module A: Public Reader Experience & Broadsheet UI
1. **Sovereign Broadsheet Design System:**
   - Clean 2-color newspaper aesthetic (`src/index.css`, `ColorPaletteCustomizer.jsx`), zero generic glassmorphism, zero emojis.
   - Universal responsive layout verified across Mobile (`360px`+), Tablet, Desktop, and Large Desktop.
2. **Dynamic Category Shelves & Breaking Ticker:**
   - Homepage top breaking-news ticker, lead hero story, and category-wise shelves (`CategoryShelvesSection.jsx`).
   - Dynamic in-place category creation, ordering, and slug management (`AdminWorkspace.jsx`).
3. **Article Reader (`ArticleReader.jsx`):**
   - Hairline reading progress bar + automatic `"X Min Read"` badge.
   - Reader accessibility font scaler (`A-` / `A` / `A+`).
   - Fact-Check & Source Credibility verification box.
   - In-article Smart Related Stories (`"Ye Bhi Padhein"`).
   - Embedded YouTube / MP4 video player (`VideoEmbedPlayer.jsx`), **1 Top Head Image + Inline Paragraph Sub-Images** (`markdownRenderer.jsx`) with face-safe `No Crop` default, and crisp broadsheet shimmer skeletons (`src/index.css`).
   - Lightweight homepage summary feed (`?summary=1`) + single-article hydration (`GET /api/articles/:id`) + Vite vendor code-splitting for fast mobile loading.
   - Native Browser History API deep linking (`/article/:slug`) + Server-Side Dynamic Meta/SSR pre-rendering (`functions/api/[[path]].js`).
4. **Search, Offline Bookmarks & Sharing:**
   - Left-side animated Search Drawer (`SearchDrawer.jsx`) + full Search Page (`SearchPage.jsx`).
   - Saved Stories / Offline Bookmarks drawer (`SavedStoriesDrawer.jsx`) persisted locally.
   - 1-click WhatsApp smart formatted share card + X/Facebook/copy-link sharing.
5. **Interactive Reader Engagement:**
   - Daily Reader Opinion Poll (`PollManager.jsx`) with 24-hour IP deduplication/rate-limiting.
   - Institutional BBC-style Footer (`Header.jsx` / `App.jsx`) with WhatsApp, Instagram, Facebook, X (Twitter), and YouTube channel links (`Admin -> Social Channels`).

---

### Module B: Multilingual AI Translation Engine (19 Languages)
1. **19-Language Instant Translation:**
   - Supports Hindi, English, Bengali, Marathi, Telugu, Tamil, Gujarati, Kannada, Malayalam, Punjabi, Odia, Assamese, Urdu, Japanese, Traditional Chinese, French, Italian, Indonesian, and Russian.
2. **3-Layer Caching & Cost Control:**
   - Client local cache + Cloudflare D1 `translations` table + Edge cache so each translated article is stored once and served free to subsequent readers.
   - Single-batch Gemini API translation with `429` quota protection, **`POST` (`2,800`-char) chunked Google GTX + MyMemory fallback** (supports up to `15,000` chars / `~2,500–3,000` words per article), and `5%` partial-cache auto-healing.
   - Mandatory `originalLanguage` resolution (supports Hindi-first, English-first, or any source language).
3. **Regional Typography Studio (`VisualFontPicker.jsx`):**
   - Per-language heading and body font customization (e.g., Devanagari, Bengali, Nastaliq Urdu, Tamil, Telugu, Playfair Display) with mobile scaling controls.

---

### Module C: Neural AI Audio Storytelling ("Listen to Story")
1. **Reader Audio Player (`TextToSpeech.jsx`):**
   - Embedded broadsheet audio player (`hi` and `en` full-story audio) with play/pause, seek scrubber, `1x`/`1.25x`/`1.5x` speed control, and `360px` mobile-safe layout.
   - Automatic `1.80s` broadcast intro chime + seamless browser Web Speech fallback if cloud audio is unavailable.
2. **Hybrid Cloud Audio Pipeline (`render-audio-worker/`, `functions/api/[[path]].js`):**
   - Render Node.js + FFmpeg worker synthesizes Gemini TTS (up to `3 x 4,000` char chunks = `12,000+` chars) and compresses to lightweight **24 kbps mono MP3** (~1 MB per long article).
   - **Backblaze B2 Cloud Storage + Cloudflare Edge Cache:** Audio files stored in Backblaze B2 (`4.5 GB` / `3.75 GB` LRU quota watchdog) and served via `/api/tts/audio/:key` with HTTP `206 Range` byte-seeking and `7-day` immutable CDN caching.
3. **Editor & Admin Sequential Audio Studio (`ArticleAudioGeneratorPanel.jsx`):**
   - Dedicated `Pending` / `Published` audio tabs and 1-by-1 sequential generator (`Translate -> HI MP3 -> EN MP3 -> Ready`) with live status badges and preview player.

---

### Module D: Editorial CMS, Workflow & Media Desk
1. **Multi-Role Workspaces (`ReporterWorkspace.jsx`, `EditorWorkspace.jsx`, `AdminWorkspace.jsx`):**
   - **Reporter Desk:** Draft creation, auto-save protection, `originalLanguage` selector, ownership lock (can only edit own drafts, cannot edit published stories or other authors' work).
   - **Editor Desk:** Review queue, edit/approve/publish, revision history, audio generation.
   - **Admin Desk:** Full platform control, theme/typography, social links, staff, monetization, legal/tips, storage & backups.
2. **Scheduled Publishing & Revision Rollback:**
   - Future publishing timer (auto-publish at scheduled IST date/time).
   - Article Revision History & 1-click Rollback modal (`ArticleRevisionModal.jsx`).
3. **Live Breaking News Timeline (`LiveUpdatesModal.jsx`):**
   - Minute-by-minute live-blog micro-updates attached to breaking stories with automatic client polling.
4. **Media Library, Inline Sub-Images & Image Resize/Crop (`MediaLibraryDesk.jsx`, `SubImagesManager.jsx`):**
   - Client-side WebP compression before upload + ImgBB unlimited cloud CDN integration + central searchable media gallery with attribution/credits.
   - **Shared Sub-Images & Crop Manager (Admin/Editor/Reporter):** Select Top Head Image, pin sub-images (`Auto` or `After Paragraph 1..10`) with captions, and customize width (`100% / 80% / 60% / 42%`), aspect ratio (`No Crop / 16:9 / 4:3 / 1:1 / 4:5`), and crop focal point (`Top-Face / Center / Bottom`).

---

### Module E: In-House Monetization & Ad Engine (`MonetizationDesk.jsx`)
1. **6 Placement Slots:**
   - Header Leaderboard, In-Article Native, Sidebar Half-Page, Homepage Feed, Footer Leaderboard, and Mobile Sticky Anchor.
2. **Dual Mode (Direct Sponsors + Google AdSense Waterfall):**
   - Supports direct local sponsor banners with start/end date-time auto-expiry, category/article targeting, and exclusions.
   - 1-Tap WhatsApp Sponsor Connect for local advertisers.
   - Google AdSense fallback + mandatory 5-policy legal compliance modal (`LegalModal.jsx`: About, Contact, Privacy, Terms, Disclaimer).
3. **Ad Analytics & Campaign History (`AnalyticsDashboard.jsx`):**
   - In-house impression & click tracking, campaign archive, and 1-click campaign re-run.

---

### Module F: Newsroom Security, RBAC & Compliance
1. **Multi-Role Authentication & RBAC (`StaffLoginModal.jsx`, `StaffPermissionsDesk.jsx`):**
   - Roles: `Developer` (Stealth) > `Primary Super Admin` > `Secondary Admin` > `Editor` > `Reporter`.
   - Salted PBKDF2/scrypt password hashing, in-memory zero-persistence tokens with 30-min inactivity auto-logout, token revocation table, and 5-attempt / 15-min brute-force lockout.
   - Self-service Journalist Registration + Password Reset via Brevo HTTP Email OTP (`60s` cooldown).
   - RFC 6238 Google Authenticator 2FA + single-use recovery codes + emergency CLI lockdown/reset (`server/cli/`).
2. **HTTP & Edge Security Hardening (`public/_headers`, `functions/api/[[path]].js`):**
   - `X-Frame-Options: DENY`, `CSP` (`frame-ancestors 'none'`), `HSTS`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`.
   - Strict origin-validated CORS (no wildcard `*` on APIs) and fail-closed `STAFF_AUTH_SECRET`.
3. **IT Rules 2021 Statutory Grievance Redressal (`GrievanceModal.jsx`, `GrievanceDesk.jsx`):**
   - Public complaint form with unique docket tracking ID, 24-hour acknowledgement, and 15-day statutory disposal countdown tracker.
4. **Anonymous Whistleblower Tip Desk (`ConfidentialTipModal.jsx`, `ConfidentialTipsDesk.jsx`):**
   - Encrypted/anonymous tip submission ("गुप्त सूचना केंद्र") visible strictly to Admin/Developer with 1-click `[ Convert to Draft Story ]`.
5. **Developer Stealth Rescue Portal (`DeveloperRescueDesk.jsx`):**
   - Hidden `/developer` & `/rescue` portal completely isolated from regular staff directory counts and public author bylines.

---

### Module G: Disaster Recovery, Cloud Storage & SEO
1. **Automated 5-Day Google Drive Backup (`cloudflare/google_drive_backup_script.gs`):**
   - Exports all D1 datasets (`articles`, `categories`, `translations`, `settings`, `presets`, `poll`, `staff`, `tips`, `grievances`, `ad_history`, `media_library`) into `PublicSpark_5Day_Backup.zip` (`1_backup_summary.txt` + `2_database_backup.zip`) and replaces in-place on Google Drive.
   - Includes 10-minute Render worker keep-alive trigger.
2. **1-Click Web Backup Upload & Restore (`StorageSettings.jsx`, `backupRestoreParser.js`):**
   - Upload `PublicSpark_5Day_Backup.zip`, `2_database_backup.zip`, or `.json` directly in Admin -> Storage & Backup, preview table counts, and restore to live Cloudflare D1 with `RESTORE` confirmation.
   - Also includes Local/VPS CLI restore (`npm run restore-backup`), pure FIFO/LRU cloud storage quota cleanup, and **Dual-Backend Portability** (runs on Cloudflare Pages + D1 Edge or standalone VPS Node.js `server/server.js` with zero frontend changes).
3. **SEO, Google News & Feeds (`functions/api/[[path]].js`):**
   - Dynamic `sitemap.xml`, Google News `news-sitemap.xml`, `rss.xml`, `robots.txt`, and JSON-LD `NewsArticle` structured data.

---

## 3. Add-On / Optional Items (Not Included by Default Unless Requested)
- **Live Weather Engine (`WeatherSection.jsx`):** Currently marked `Deferred` in `project-planning/CHECKLIST.md` (can be sold as an optional add-on when enabled).
- **External Free-Tier / Client-Supplied Keys Required for Live Cloud Features:**
  - `GEMINI_API_KEY` (and optional `GEMINI_TTS_API_KEY`) for new AI translations & TTS
  - `IMGBB_API_KEY` for cloud image hosting
  - `BREVO_API_KEY` + `SENDER_EMAIL` for Email OTP
  - `B2_KEY_ID`, `B2_APP_KEY`, `B2_BUCKET_ID` for Backblaze B2 audio storage
  - `STAFF_AUTH_SECRET`, `CRON_BACKUP_SECRET`, `RENDER_AUDIO_SECRET`

