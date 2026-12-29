-- Per-part ETags and SHA-256 digests recorded by putLinkPart so completion and
-- lost-completion recovery bind only to the bytes the sender uploaded.
ALTER TABLE link_objects ADD COLUMN uploaded_parts TEXT;
