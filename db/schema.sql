-- BeggingForBytes (BFB) — Idempotent Postgres schema
-- Matches better-auth@1.7.32 getAuthTables({}) exactly (no stale @better-auth/cli needed).

-- Better Auth core tables
CREATE TABLE IF NOT EXISTS "user" (
  "id"            TEXT PRIMARY KEY,
  "name"          TEXT NOT NULL,
  "email"         TEXT NOT NULL UNIQUE,
  "emailVerified" BOOLEAN NOT NULL DEFAULT FALSE,
  "image"         TEXT,
  "createdAt"     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "session" (
  "id"        TEXT PRIMARY KEY,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "token"     TEXT NOT NULL UNIQUE,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "userId"    TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" ("userId");

CREATE TABLE IF NOT EXISTS "account" (
  "id"                    TEXT PRIMARY KEY,
  "accountId"             TEXT NOT NULL,
  "providerId"            TEXT NOT NULL,
  "userId"                TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "accessToken"           TEXT,
  "refreshToken"          TEXT,
  "idToken"               TEXT,
  "accessTokenExpiresAt"  TIMESTAMPTZ,
  "refreshTokenExpiresAt" TIMESTAMPTZ,
  "scope"                 TEXT,
  "password"              TEXT,
  "createdAt"             TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" ("userId");

CREATE TABLE IF NOT EXISTS "verification" (
  "id"         TEXT PRIMARY KEY,
  "identifier" TEXT NOT NULL,
  "value"      TEXT NOT NULL,
  "expiresAt"  TIMESTAMPTZ NOT NULL,
  "createdAt"  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");

-- Single-row global quota ledger (always locked before user_quotas)
CREATE TABLE IF NOT EXISTS global_quota (
  id             SMALLINT PRIMARY KEY CHECK (id = 1),
  used_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  reserved_bytes BIGINT NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO global_quota (id, used_bytes, reserved_bytes)
VALUES (1, 0, 0) ON CONFLICT (id) DO NOTHING;

-- Per-user active storage + concurrent upload ledger
CREATE TABLE IF NOT EXISTS user_quotas (
  user_id        TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  used_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  reserved_bytes BIGINT NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  active_uploads INTEGER NOT NULL DEFAULT 0 CHECK (active_uploads >= 0),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-user daily upload budget (3 GB/UTC day; NOT refunded on cancel/revoke)
CREATE TABLE IF NOT EXISTS user_daily_usage (
  user_id        TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  usage_date     DATE NOT NULL,
  bytes_reserved BIGINT NOT NULL DEFAULT 0 CHECK (bytes_reserved >= 0),
  PRIMARY KEY (user_id, usage_date)
);

-- Core transfer lifecycle table
CREATE TABLE IF NOT EXISTS transfers (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  idempotency_key     TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN (
                        'INITIATED', 'COMPLETING', 'COMPLETED',
                        'ABORTING', 'ABORTED', 'REVOKED', 'EXPIRED', 'FAILED'
                      )),

  -- File metadata & fingerprint
  filename            TEXT NOT NULL,
  declared_size       BIGINT NOT NULL CHECK (declared_size >= 1 AND declared_size <= 524288000),
  part_size           INTEGER NOT NULL DEFAULT 8388608 CHECK (part_size = 8388608),
  total_parts         INTEGER NOT NULL CHECK (total_parts >= 1 AND total_parts <= 63),
  file_last_modified  BIGINT NOT NULL,
  partial_hash        TEXT NOT NULL,
  sha256_hex          TEXT,
  composite_etag      TEXT,

  -- R2 state
  object_key          TEXT NOT NULL UNIQUE,
  r2_upload_id        TEXT,
  write_id            UUID NOT NULL DEFAULT gen_random_uuid(),
  presign_calls_count INTEGER NOT NULL DEFAULT 0,   -- Capped at (total_parts * 10 + 50) per Fix 6

  -- Sharing code & expiry
  expiry_hours        SMALLINT NOT NULL DEFAULT 24 CHECK (expiry_hours IN (1, 24)),
  code_hmac           TEXT UNIQUE,
  code_ciphertext     BYTEA,
  code_iv             BYTEA,
  code_auth_tag       BYTEA,

  -- Counters & lifecycle timestamps
  download_count      INTEGER NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  last_redeemed_at    TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  upload_expires_at   TIMESTAMPTZ NOT NULL,
  completed_at        TIMESTAMPTZ,
  expires_at          TIMESTAMPTZ,
  revoked_at          TIMESTAMPTZ,
  aborted_at          TIMESTAMPTZ,
  object_deleted_at   TIMESTAMPTZ,
  quota_released_at   TIMESTAMPTZ,

  UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_transfers_user_created ON transfers (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transfers_active_cleanup ON transfers (status, upload_expires_at)
  WHERE status IN ('INITIATED', 'COMPLETING', 'ABORTING');
CREATE INDEX IF NOT EXISTS idx_transfers_expiry_cleanup ON transfers (status, expires_at)
  WHERE status = 'COMPLETED';
CREATE INDEX IF NOT EXISTS idx_transfers_unreleased_cleanup ON transfers (status, quota_released_at)
  WHERE quota_released_at IS NULL AND status IN ('REVOKED', 'EXPIRED', 'FAILED');

-- Postgres-backed rate limit counter (fixed 10-min UTC windows, atomic upsert per Fix 9)
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  hit_count  INTEGER NOT NULL DEFAULT 1,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_expires ON rate_limits (expires_at);
