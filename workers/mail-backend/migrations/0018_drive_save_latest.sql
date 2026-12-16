-- A reload finds the account's latest page save of an attachment among that attachment's live Drive save records.
CREATE INDEX directory_api_keys_drive_saves ON directory_api_keys (workspace_id, fingerprint, expires_at) WHERE key GLOB 'drive:*';
