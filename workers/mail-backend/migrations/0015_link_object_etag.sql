-- Older completed uploads retain their original version-based identity check.
ALTER TABLE link_objects ADD COLUMN etag TEXT;
