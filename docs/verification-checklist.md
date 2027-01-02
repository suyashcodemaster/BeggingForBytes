# Verifying BeggingForBytes

Use the [setup instructions](../README.md#local-setup) first. Never paste a share code, signed URL, cookie or environment file into a test report.

## Commands

| Command | Scope |
| --- | --- |
| `npm ci`, `npm run build`, `npm run check` | Production build, TypeScript, unit tests, credential scan of Git files, history and client assets. CI uses no service credentials. |
| `npm run test:r2` | Write and remove disposable objects. Check signed length, part sizes, CORS, MD5, the composite ETag and Range downloads. |
| `npm run test:integration` | Run API, upload browser and sharing suites against the local production build. |
| `npm run test:large` | Run the upload browser suite with an additional random 500 MiB file, real reload, two tabs, full download and concurrent revocation. Allow at least 1 GiB of local disk space and network traffic. |
| `npm run verify:prod` | **Maintainers only.** Exercises the public production alias with temporary test accounts, a 24 MiB upload, downloads and revocation. Use only with matching production credentials and permission to write test data. |

Integration tests require Node 24, installed Chrome, an available PostgreSQL server with schema creation privileges and a private development bucket with the CORS settings from the README. Leave localhost ports 3000, 3210 and 3220 free. Rebuild after changing the app. The test runner starts Next.js itself.

Each local suite creates a random schema, checks its search path, installs the schema from `db/schema.sql` and provisions temporary sessions. Teardown targets the test users’ storage keys and the suite’s own schema. The live test uses the configured application database directly, checks for unrelated cleanup work first and removes its own test users. Rate-limit records expire normally. Never run the local failure injector against production.

## Seven acceptance checks

| Check | How to reproduce | Expected result |
| --- | --- | --- |
| Network interruption | `test-upload-browser.mjs` loses the first start response and disconnects Chrome during upload. | The retry uses the same key. The UI pauses and recovers. Only successful completion reveals a code. |
| Resume | The browser tests change file bytes inside and outside the sampled fingerprint, then choose the original file. The large test reloads after part 1. | Wrong content sends no parts. Re-hash saved parts and upload only missing or damaged parts. The reconstructed download matches SHA-256. |
| Repeated requests | `test-upload-api.mjs` races starts and completions. Replay a key with conflicting metadata. | One reservation, one completed charge and one code. A conflicting start returns 409. |
| Two tabs | Start a transfer in one tab and try to resume or cancel it in another. | On browsers with Web Locks, the second tab reports the active transfer without signing, sending or aborting parts. |
| Revoke | Keep a download open and revoke twice. `test-shares.mjs` also injects one storage deletion failure. | After confirmed deletion a new Range request fails. On failure, redemption is blocked, quota remains held and the owner can retry. A stream already open may finish. |
| Access control | Use two fixture accounts and an unauthenticated client. | Other users receive 404 for parts, signing, completion, abort, code access, replacement and revoke. Signed-out management requests return 401. |
| Attempt limits | Send sequential and simultaneous invalid fixtures and concurrent valid lookups in an isolated schema. | A fixed ten-minute window admits at most ten failed attempts or thirty total attempts per IP. Further attempts return 429 with `Retry-After`. |

## Storage and recovery invariants

1. The R2 clients use `WHEN_REQUIRED` for checksum calculation and response validation. Exercise both the correct length and an oversized PUT. Record HTTP/2 as untested if the endpoint negotiates only HTTP/1.1. Completion checks actual sizes independently.
2. After storage commits and the database still says `COMPLETING`, retry completion. Only the expected write ID, length and composite ETag permit recovery.
3. Only a locked `COMPLETING` row may move reserved bytes to used bytes and issue the first code. Concurrent retries must return that same receipt.
4. List and resume `COMPLETING` uploads. Expired uploads in that state and pending `ABORTING` rows must be reclaimable.
5. A wrong part returns 422 and identifies the part. Keep the multipart upload available for selective repair.
6. Sign at most three parts per call for 900 seconds. Enforce a lifetime budget of `10 × part count + 50` signed URLs.
7. Replay a reservation with no multipart ID. Persist only one winning ID and abort redundant multipart uploads.
8. Run overlapping expiry and cancellation attempts. Verify storage cleanup and a single quota release, including the crash window after R2 completion. Daily usage remains charged.
9. Reserve redemption attempts atomically. Invalid, expired and revoked codes have the same public response. The server enforces the limit without relying on a WAF.

## Release checks

- Verify the deployment commit and production alias. Check private bucket access, allowed upload origins, ETag exposure, one-day multipart abort and two-day object deletion policies in the storage console.
- Confirm `GET /api/internal/cleanup` rejects missing or incorrect credentials. Run authorized cleanup only against controlled test data. Check the daily 03:00 UTC schedule separately. Upload start also reclaims expired items.
- Downloads use direct presigned R2 GETs bounded by share expiry. Compare attachment metadata, full SHA-256, Range responses, code replacement and post-revoke behavior. There is no download proxy.
- Check 320, 390 and 1024 px widths. The browser suites run axe on the main screens, exercise focus return after Escape, and test saving the QR. Try keyboard navigation and a real mobile share sheet separately.
- Verify GitHub and Google (when enabled) with real accounts. Reload Send, search History, sign out, and reopen both pages. Both should redirect to sign-in. Try Back from the provider and retry in the same tab.
- `npm test` checks missing, mismatched and reused OAuth state with disposable in-memory verifications. The browser suite checks the five-minute retry guidance, provider errors and Back. During a local database outage, protected APIs should return 503 and sign-in callbacks should return to the login page with retry instructions.
- Review service usage before repeating large tests. Cleanup does not reverse consumed request or network allowances.
