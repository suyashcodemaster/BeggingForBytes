# BeggingForBytes (BFB)

Temporary, resumable file sharing up to **500 MiB**. Send files directly to private object storage in **8 MiB** chunks, verify end-to-end integrity with per-part MD5 ETags and SHA-256, hand off a 10-character sharing code (or `#fragment` link / QR code) that expires in **1 hour** or **24 hours**, and revoke access immediately.

**Live app:** https://beggingforbytes.vercel.app

## What You Can Do

- **Send a file (`/upload`, GitHub sign-in):** upload up to `500 MiB` (`524,288,000` bytes) with live per-part progress, pause/auto-resume across network drops, and safe reload recovery.
- **Resume safely after reloads:** re-select the original file; BFB checks filename, size, and a head/middle/tail SHA-256 fingerprint, then MD5-verifies every committed part against storage before skipping it. Active `COMPLETING` uploads are included too.
- **Share cleanly:** receive a 10-character Crockford Base32 code (`XXXXX-XXXXX`), a fragment link (`/s#CODE` so codes stay out of HTTP logs and `Referer` headers), a local SVG QR code, and the expected SHA-256 digest only after server-side integrity verification completes.
- **Retrieve without an account (`/s`):** paste the code or open the link, inspect metadata and SHA-256 verification commands (`shasum`, `sha256sum`, `Get-FileHash`), and download directly with byte-range resume support until the share expires.
- **Manage & revoke (`/dashboard`):** monitor active storage (`1.5 GB`), daily UTC upload budget (`3 GB`), and concurrent uploads (`2`), re-copy active codes/links/QR codes, resume incomplete uploads, or revoke shares immediately. If storage deletion cannot be confirmed, the UI displays **Revoke incomplete** with a **Retry revoke** button rather than showing false success.

## Architecture (Direct R2 Presigned Mode — Fallback 2)

```text
Sender Browser ──(GitHub OAuth, control API)──▶ Next.js App Router (Vercel Hobby, sin1)
      │                                                   │
      │  (3x concurrent XHR PUT,                          ▼
      │   8 MiB parts, signed Content-Length)     Neon Postgres (aws-ap-southeast-1)
      ▼                                                   ▲
Cloudflare R2 (private bucket, APAC) ◀──(ListParts / Complete / Head / Delete / Presign GET)
      ▲
      │  (direct presigned GET until share expiry, Range 206 supported)
Recipient Browser ──(POST /api/shares/redeem)──▶ Next.js App Router
```

- No Cloudflare Worker proxy (`worker/`), download token service, or Vercel Schedules are used.
- File bytes never traverse Vercel Functions.
- Cleanup runs through three layers: immediate abort/delete on user action, opportunistic expired-item reclamation inside `POST /api/uploads/start`, a daily Vercel cron (`GET /api/internal/cleanup`, `0 3 * * *` UTC, `CRON_SECRET` Bearer auth), plus R2 bucket lifecycle rules (`1 day` abort incomplete multipart uploads, `2 days` object expiration).
- Global storage is capped at `8 GB` decimal (`1.5 GB`/user active, `3 GB`/user/UTC day non-refundable on cancel/revoke, `2` concurrent uploads/user) to stay comfortably inside R2's free tier.

## Local Setup

Full setup details, R2 CORS/lifecycle policies, environment variables, Day 1 smoke test outputs, and the verification record live in [docs/verification-checklist.md](docs/verification-checklist.md).

```bash
npm install
cp .env.example .env.local   # fill Neon DATABASE_URL, GitHub OAuth, R2 keys, and 32-byte hex secrets
npm run migrate              # applies db/schema.sql idempotently
npm run dev                  # starts http://localhost:3000
```

Test scripts (run against configured real Neon & R2 resources; each script cleans up its test rows and objects):

- `npm run day1:r2` — R2 signed `Content-Length`, ALPN check, `ListParts` ETags, composite ETag, `IfNoneMatch`, and unequal-part `400 InvalidPart`.
- `node scripts/test-upload-api.mjs` — control plane, idempotency, concurrency limits, Fixes 1–8.
- `node scripts/test-upload-browser.mjs` — real Chrome uploader, offline pause/auto-resume, Web Locks, Fix 4, Fix 5 (set `PLAYWRIGHT_CORE_PATH`).
- `node scripts/test-phase4.mjs` — `/s#CODE` redemption, Range `206`, `REVOKE INCOMPLETE` + retry, Fix 9 rate limit, cron cleanup.
- `node scripts/verify-prod.mjs` — end-to-end verification against `https://beggingforbytes.vercel.app`.

## Known Limits & Honest Trade-Offs

- **No `nosniff` or `CSP: sandbox` header on downloads:** R2 presigned `GET` URLs cannot inject `X-Content-Type-Options: nosniff` or `Content-Security-Policy: sandbox`. `Content-Disposition: attachment`, `Content-Type: application/octet-stream`, and `Cache-Control: private, no-store` are locked into object metadata at `CreateMultipartUpload`.
- **Daily scheduled cleanup:** Vercel Hobby cron executes once per day (`0 3 * * *` UTC). Between runs, expired rows are reclaimed opportunistically during `POST /api/uploads/start`, and R2 lifecycle rules backstop cleanup at `1 day` (incomplete multipart) / `2 days` (objects).
- **Downloads already running at revoke:** revoking marks the share `REVOKED` and wipes its encrypted code in Postgres first (blocking new redemptions immediately), then deletes the R2 object (blocking subsequent `Range` requests with `404`), but an already-open single HTTP `200` TCP stream may finish transferring.
- **Google OAuth:** wired behind `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (the Google button appears automatically when both env vars are configured). GitHub OAuth is active in production; recipients never need an account.
- **R2 `http/1.1` only:** `*.r2.cloudflarestorage.com` negotiates `http/1.1` via ALPN (not `h2`).
- **Sender-asserted SHA-256:** verifies end-to-end byte integrity against corruption or truncation, not against a malicious sender intentionally publishing mismatched hashes.
- **No malware scanning or file-content E2EE.**
- **Free-tier terms:** Vercel Hobby is for non-commercial personal/evaluation use; hard decimal quotas and a `$1` Cloudflare budget alert guard against unexpected R2 charges.
