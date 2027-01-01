-- Link storage checks that may have left probe objects or uploads in a bucket.
-- mail-web writes a row before a check's first provider write and deletes it once
-- the bucket is known to hold nothing of the check. mail-backend's cron recovers the
-- rows that stay (packages/link-storage/README.md). The location is the one the check
-- used, because a create has no link_storage_locations row yet. The write credential
-- is stored sealed only (AES-256-GCM under LINK_CRED_KEK, bound to workspace and nonce).
CREATE TABLE link_probes (
  workspace_id TEXT NOT NULL CHECK (length(workspace_id) BETWEEN 1 AND 58),
  nonce TEXT NOT NULL CHECK (length(nonce) = 24 AND NOT nonce GLOB '*[^0-9a-f]*'),
  endpoint TEXT NOT NULL CHECK (length(endpoint) BETWEEN 9 AND 512 AND endpoint GLOB 'https://*'),
  region TEXT NOT NULL CHECK (length(region) BETWEEN 1 AND 32),
  bucket TEXT NOT NULL CHECK (length(bucket) BETWEEN 3 AND 63),
  prefix TEXT NOT NULL CHECK (length(prefix) <= 256),
  path_style INTEGER NOT NULL CHECK (path_style IN (0, 1)),
  -- The check may still write before this time.
  recover_after INTEGER NOT NULL CHECK (typeof(recover_after) = 'integer'),
  key_version INTEGER NOT NULL CHECK (typeof(key_version) = 'integer' AND key_version BETWEEN 1 AND 255),
  write_sealed TEXT NOT NULL CHECK (length(write_sealed) BETWEEN 40 AND 2048),
  -- The next recovery run; a running one moves it ahead, so it is also the lease.
  next_attempt_at INTEGER NOT NULL CHECK (typeof(next_attempt_at) = 'integer'),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (typeof(attempts) = 'integer' AND attempts >= 0),
  PRIMARY KEY (workspace_id, nonce)
);
CREATE INDEX link_probes_due ON link_probes (next_attempt_at);
