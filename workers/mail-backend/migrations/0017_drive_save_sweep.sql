-- The scheduled sweep finds expired Drive save records without reading the rest of the table.
CREATE INDEX directory_api_keys_drive_expiry ON directory_api_keys (expires_at) WHERE key GLOB 'drive:*';
