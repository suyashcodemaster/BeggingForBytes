# BeggingForBytes

Send one file up to **500 MiB**. Share a ten-character code, link or QR. Anyone with the code can retrieve the file without signing in for **1 or 24 hours** after verification.

[Send a file](https://beggingforbytes.vercel.app/upload) · [Receive a file](https://beggingforbytes.vercel.app/s) · [Transfer history](https://beggingforbytes.vercel.app/dashboard) · [Test coverage](docs/verification-checklist.md)

## Using the app

1. **Send.** Sign in with GitHub or the configured Google provider. Pick a file and choose the lifetime of the code. You can pause the upload. Network interruptions pause it automatically.
2. **Resume.** After a reload, open Send and select the original file again. The app verifies the file and checks each saved part against storage. Only missing or damaged parts need to be sent again.
3. **Share.** Copy the code or link, save the QR image, or use the system share sheet on supported devices. Treat all three as private.
4. **Receive.** Paste the code or sharing link, select Retrieve and save the file. Choose the downloaded copy to compare its size and SHA-256 on your device. The checker never uploads that copy.
5. **Manage.** Search by filename or filter History by status. Redemptions count successful code lookups, including repeated lookups by the same person. They do not confirm a download finished.

| Sender action | Effect |
| --- | --- |
| Replace code | Disables the old code, link and QR without a second upload. Existing signed download URLs remain valid. Expiry stays the same. |
| Revoke | Blocks new redemptions first. Confirms deletion before reporting success. An open download may finish. |
| Retry revoke | Finishes storage cleanup after a failure. Until then, a previously issued download URL may still work. |

## How it works

```text
Sender ── control requests ──▶ Next.js on Vercel ◀── code lookup ── Recipient
  │                              │          │                          ▲
  │                 accounts, quotas,       └── storage operations     │
  │                 transfer state                       │             │
  │                              ▼                       ▼             │
  │                        Neon Postgres           Private R2 bucket   │
  └────────────── signed part uploads ──────────────────▶ │ ── GET ─────┘
```

- The browser hashes in a web worker and uploads up to three 8 MiB parts concurrently. File bytes go directly to R2. The Next.js API handles identity, quotas, validation and signing.
- A new upload reserves bytes once per user and request key. A Web Lock keeps two tabs on the same origin from overwriting each other’s parts. A committed object can be recovered after a crash using its write ID, size and multipart ETag.
- The server checks part lengths and MD5 ETags. The sender supplies the whole-file SHA-256. A matching digest detects corruption, but cannot guarantee that a file is safe or the sender is trustworthy. There is no malware scan or end-to-end file encryption.
- Sharing links use `/s#CODE`. The browser sends the code in the redemption POST body. HMAC lookup, encrypted owner copies and per-IP attempt limits protect code access. Presigned URLs are bearer credentials and should never be logged.
- Direct downloads are attachments with `application/octet-stream` and `private, no-store`. R2 does not add the app’s `nosniff` or a sandbox policy. An already saved copy cannot be recalled.

### Limits

| Resource | Limit |
| --- | --- |
| File | 1 byte through 524,288,000 bytes, up to 63 parts |
| Incomplete upload | 24 hours from reservation |
| Active transfers | 2 concurrent uploads and 1.5 GB active storage per user |
| Daily reservations | 3 GB per user, reset at midnight UTC. Canceling or revoking does not refund this budget. |
| Service storage | 8 GB reserved and completed combined |
| Retrieval | 10 failures or 30 total attempts per IP per fixed ten-minute window |

Storage quotas use decimal GB. Part sizes use binary MiB. Quotas bound stored bytes, but cannot guarantee a zero bill under arbitrary request traffic. Check [R2 Standard usage and operation allowances](https://developers.cloudflare.com/r2/pricing/) before running large tests.

## Local setup

Use Node 24 and npm. Use a dedicated development database and private R2 bucket. Do not put real credentials into `.env.example`.

```sh
npm ci
cp .env.example .env.local
# Fill the values below before migrating.
npm run migrate
npm run dev
```

| Environment variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string, with certificate verification enabled |
| `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL` | Same app origin, locally `http://localhost:3000` |
| `BETTER_AUTH_SECRET` | Random server-only session secret |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub OAuth app |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Optional pair for Google sign-in |
| `R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Credentials restricted to the private upload bucket |
| `CODE_HMAC_SECRET`, `CODE_ENC_KEY`, `RATE_LIMIT_SECRET`, `CRON_SECRET` | Independent 32-byte random hex strings |

Generate each secret independently with `openssl rand -hex 32`. Register the app origin plus `/api/auth/callback/github` and, if enabled, `/api/auth/callback/google` with the corresponding providers.

Configure [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/) to allow `PUT` from the app origin, accept `Content-Type` and expose `ETag`. Configure [lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/) to abort incomplete uploads after one day and delete completed objects after two days. Keep public bucket access disabled.

## Finding your way around

| Directory | What lives there |
| --- | --- |
| `src/app` | Next.js pages, API routes and the design tokens shared with Tailwind |
| `src/components` | Sender and receiver views, History and themed shadcn/ui controls |
| `src/hooks`, `src/workers` | Multipart upload state and off-thread file hashing |
| `src/lib` | Storage, validation, quota accounting, cleanup and sharing logic |
| `db`, `scripts` | PostgreSQL schema, migrations and test fixtures |

## Verification and deployment

```sh
npm run build
npm run check
```

CI builds the app, type-checks, runs the unit tests and scans tracked files, Git history and browser assets for credential patterns. Integration tests require explicit local configuration, R2 access and Chrome. See the [test guide](docs/verification-checklist.md) before running them.

Deploy the Git repository to Vercel with the production origin, OAuth callbacks, R2 CORS settings and server secrets configured. Apply `db/schema.sql` with `npm run migrate` for a fresh database. `vercel.json` schedules daily cleanup at 03:00 UTC via `GET /api/internal/cleanup` with the cron bearer secret. New uploads also trigger a small cleanup batch. Expiry is enforced on reads independently of the schedule.
