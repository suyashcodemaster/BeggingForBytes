# BeggingForBytes (BFB) — Ops & Verification Checklist

This record matches the exact deployed architecture at `https://beggingforbytes.vercel.app` (Direct R2 Presigned Mode / Fallback 2).

## 1. Deployed Infrastructure

| Layer | Resource / Setting |
| :--- | :--- |
| GitHub | `suyashcodemaster/BeggingForBytes` (public) |
| Vercel | `beggingforbytes` (Hobby, function region `sin1`, daily cron `0 3 * * *` UTC → `GET /api/internal/cleanup`) |
| Neon Postgres | `beggingforbytes` (`aws-ap-southeast-1`, Free plan, pooled `DATABASE_URL`) |
| Cloudflare R2 | `relay-24h-private` (`APAC`, `Standard`, private; bucket-scoped token Item Read + Item Write only) |
| Budget Alert | `Relay $1 Budget Alert` (`billing_budget_alert`, `$1` threshold, email alert) |
| Auth | Better Auth `1.7.32` with GitHub + Google OAuth (`emailAndPassword: false`, DB-backed HTTP-only cookies) |

### R2 CORS Policy (`relay-24h-private`)
```json
{
  "rules": [
    {
      "id": "BFBUploadCORS",
      "allowed": {
        "origins": ["http://localhost:3000", "https://beggingforbytes.vercel.app"],
        "methods": ["PUT"],
        "headers": ["content-type"]
      },
      "exposeHeaders": ["ETag"],
      "maxAgeSeconds": 3600
    }
  ]
}
```

### R2 Lifecycle Rules (`relay-24h-private`)
- `abort-incomplete-multipart-1d`: abort incomplete multipart uploads after `86400` seconds (1 day).
- `expire-objects-2d`: delete objects after `172800` seconds (2 days).

### Environment Variables (`.env.example`)
- `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL`
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` (separate local and production GitHub OAuth Apps)
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`
- `CODE_HMAC_SECRET`, `CODE_ENC_KEY`, `RATE_LIMIT_SECRET`, `CRON_SECRET` (32-byte random hex each)

- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (optional — enables Google OAuth button automatically when both are set)

No `worker/` directory, `WORKER_DOWNLOAD_BASE_URL`, or `DOWNLOAD_TOKEN_SECRET` exist in this build.

## 2. Fixes Implemented (1–9)

| # | Fix | Where Implemented & Verified |
| :-: | :--- | :--- |
| 1 | R2 `S3Client` `requestChecksumCalculation` & `responseChecksumValidation` = `"WHEN_REQUIRED"` | `src/lib/r2.ts`, `scripts/day1-r2-tests.mjs` |
| 2 | `/complete` retry: `NoSuchUpload` / `412` → `HeadObject` checks `write-id`, size, composite ETag | `src/app/api/uploads/[id]/complete/route.ts` (`test-upload-api.mjs` PASS 9) |
| 3 | Concurrent `/complete`: re-check status under row lock in final tx; only `COMPLETING` moves quota & mints code; `COMPLETED` returns existing code | `src/app/api/uploads/[id]/complete/route.ts` (`test-upload-api.mjs` PASS 9, `verify-prod.mjs` PASS PROD-3b) |
| 4 | Resume & `/parts` include `COMPLETING` rows; cleanup handles expired `INITIATED`, `COMPLETING`, `ABORTING` | `parts/route.ts`, `ResumeBanner.tsx`, `src/lib/cleanup.ts` (PASS 8, B1, Phase 4 PASS 8) |
| 5 | Bad part does not abort the upload; re-upload only affected parts | `complete/route.ts`, `useMultipartUpload.ts` (`test-upload-api.mjs` PASS 7, `test-upload-browser.mjs` PASS C) |
| 6 | Sign 3 URLs at a time, 15-min (`900s`) expiry, cap `total_parts * 10 + 50` | `validation.ts`, `parts/sign/route.ts`, `useMultipartUpload.ts` (`test-upload-api.mjs` PASS 5) |
| 7 | `/start` replay without `r2_upload_id`: create, save only if NULL, abort extra | `start/route.ts` (`test-upload-api.mjs` PASS 3) |
| 8 | No advisory lock; idempotent cleanup releases quota only once (`quota_released_at IS NULL`) | `src/lib/cleanup.ts` (`test-upload-api.mjs` PASS 12, Phase 4 PASS 8) |
| 9 | Atomic increment-and-return rate limit upsert (Vercel WAF rule optional, not configured) | `src/lib/rate-limit.ts` (Phase 4 PASS 7, `verify-prod.mjs` PASS PROD-7) |

## 3. Verified Results Checklist

### Day 1 R2 Tests (`npm run day1:r2`)
- [x] Test 1 (HTTP/1.1): oversized `6 MiB` and chunked `6 MiB` against `5 MiB` signed `Content-Length` rejected with `403 SignatureDoesNotMatch`; `0` committed parts. Control `5 MiB` returned `200`, matching MD5 ETag, `Access-Control-Expose-Headers: ETag,Content-Length,Content-Range`.
- [x] Test 1 ALPN note: `*.r2.cloudflarestorage.com` negotiates `http/1.1` only (`h2` not offered; forced HTTP/2 failed with `ERR_HTTP2_ERROR` and committed `0` parts).
- [x] Test 2: Skipped (Fallback 2 selected from the start; no Cloudflare Worker).
- [x] Test 3: `ListParts` ETags match local MD5; composite ETag matched (`48915a67055e6669b74450e4a7c2bc9b-2`); post-complete `ListParts` returned `NoSuchUpload` and `HeadObject` verified `write-id`/size/composite ETag; presigned `GET` `Range` returned `206` with `Content-Disposition: attachment`, `Content-Type: application/octet-stream`, `Cache-Control: private, no-store`, and confirmed **`x-content-type-options: null`** and **`content-security-policy: null`**; unequal non-trailing parts (`5/6/1 MiB`) rejected with `400 InvalidPart`.

### Phase 1 — Auth & Schema
- [x] `db/schema.sql` migrated cleanly against Neon (`9` tables, `global_quota` seed row verified).
- [x] Real production GitHub OAuth sign-in on `https://beggingforbytes.vercel.app` created `"user"` + `"account"` (`providerId: 'github'`) rows; sign-out deleted the `"session"` row immediately (`sessions: []`).
- [x] Real production Google OAuth sign-in on `https://beggingforbytes.vercel.app` created `"user"` + `"account"` (`providerId: 'google'`) rows and landed on `/upload`; sign-out deleted the `"session"` row immediately (`sessions: []`).
- [x] Fixed `state_mismatch` redirect from immutable Vercel deployment URLs by hopping `/login` to `NEXT_PUBLIC_APP_URL` before starting OAuth and setting `onAPIError.errorURL: '/login'`.

### Phase 2 — Control Plane (`node scripts/test-upload-api.mjs`)
- [x] All 12 checks passed against real Neon + real R2 (unauth `401`, parallel idempotent `/start`, Fix 7, concurrent limit `429`, Fix 6, real 20 MiB upload, Fix 5, Fix 4, Fix 2 + Fix 3 concurrent `/complete`, cross-user `404`, abort keeping daily budget non-refunded, Fix 8 concurrent cleanup).

### Phase 3 — Browser Uploader (`node scripts/test-upload-browser.mjs`, real Chrome)
- [x] Fixed real offline race caught in Chrome (`POST /parts/sign` and `POST /complete` now pause on offline `fetch` failures instead of failing with `"Failed to fetch"`).
- [x] Offline mid-`PUT` cut → pause → auto-resume → matching SHA-256 → local SVG QR modal.
- [x] `ResumeBanner` showed `COMPLETING` row (`FINALIZING PENDING`, `2 / 3 parts uploaded`).
- [x] Decoy file with identical name and size rejected via `partialHash` (`0` PUTs).
- [x] Web Lock blocked second tab with `0` `/parts`, `/parts/sign`, or R2 `PUT` requests.
- [x] Resume skipped Parts 1–2 and uploaded only `partNumber=3`.
- [x] Fix 5 (`422` simulated on first `/complete` for part 2) re-uploaded only part 2 and completed with matching SHA-256.
- [x] `ResumeBanner` Cancel confirmed `ABORTED` and released quota.
- [x] Zero unexpected console errors.

### Phase 4 — Redemption, Revoke, Cleanup & Dashboard (`node scripts/test-phase4.mjs`)
- [x] Unauthenticated cron/code/revoke → `401`; cross-user code/revoke → `404`.
- [x] Incognito `/s#CODE` auto-filled from `#fragment`, redeemed, Range `206` + full SHA-256 matched, `nosniff` absent, `download_count` stayed `1`.
- [x] Dashboard displayed `REVOKE INCOMPLETE` + `Retry revoke` on simulated `502`.
- [x] Real `Retry revoke` deleted R2 object (old presigned `GET` → `404`), wiped encrypted code columns (`NULL`), released quota, and returned byte-identical `404` for revoked vs bogus code.
- [x] Fix 9 atomic rate limit: 10× `404` followed by 2× `429` with `Retry-After`.
- [x] `GET /api/internal/cleanup` reclaimed expired share & `COMPLETING` upload idempotently.

### Phase 5 — Live Production Verification (`node scripts/verify-prod.mjs` on `https://beggingforbytes.vercel.app`)
- [x] `PASS PROD-0`: Unauth `401` and live `GET /api/internal/cleanup` `200` (`errors: 0`).
- [x] `PASS PROD-3a`: Parallel `/start` idempotency (`[200, 201]`, reserved once).
- [x] `PASS PROD-4`: Real Chrome Web Lock blocked Tab 2 with `0` requests on prod.
- [x] `PASS PROD-1/2`: Real production CORS resume skipped Part 1, survived mid-Part-2 offline cut (`putParts: ['2', '2', '3']`), completed with matching SHA-256 (`A2HDH-H2529`).
- [x] `PASS PROD-3b`: Live `/complete` replay returned identical code and exact quota.
- [x] `PASS PROD-6`: All 6 cross-user endpoints returned `404`.
- [x] `PASS PROD-5`: Redeem `206`, revoke `200`, post-revoke Range `404`, uniform `404`, ciphertext wiped.
- [x] `PASS PROD-7`: Live rate limit after 2 prior fails returned 8× `404` then 2× `429`.
- [x] Final audit: `r2Objects: 0`, `r2OpenMultipartUploads: 0`, `globalQuota: { used_bytes: '0', reserved_bytes: '0' }`.

## 4. Explicitly Unverified Paths

- Automatic Vercel Hobby daily cron trigger firing on schedule at `0 3 * * *` UTC (endpoint itself verified live via manual `GET` with `CRON_SECRET`).
- Full `500 MiB` (`63`-part) transfer timing and browser RAM profiling (verified up to `24 MiB` / `3` parts).
- `Fast 3G` throttling end-to-end (tested with hard offline cuts and real network transfers).
- Already-open HTTP `200` download TCP stream racing with revoke (documented Fallback 2 limit; subsequent `Range` requests verified to return `404`).
- Real R2 `DeleteObject` transient failure returning `502 REVOKE_INCOMPLETE` (UI retry path verified via Playwright `502` interception).
- Forced `IfNoneMatch: '*'` collision with a foreign `write-id`.
- Optional Vercel WAF `404`-filtered rate-limit rule (not configured; Postgres atomic limiter Fix 9 is active).
- Same-email account linking between GitHub and Google (both live sign-ins verified cleanly using two distinct verified emails).
- `pg` future-major notice: `sslmode=require` will adopt libpq semantics in `pg-connection-string` v3 / `pg` v9 (current behavior uses `verify-full`).
