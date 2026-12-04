-- Keeps the exact uploaded file in Backblaze B2 so Download can return the
-- original instead of Mux's re-encoded rendition. Additive and idempotent -
-- safe to run more than once, and safe to apply BEFORE the code that uses it
-- deploys. original_b2_key stays NULL until the B2 upload has fully completed;
-- NULL always means "no original, serve the capped-1080p rendition".
-- Take a fresh backup (node scripts/db-backup/backup.js) before running.

ALTER TABLE assets ADD COLUMN IF NOT EXISTS original_b2_key text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS original_file_name text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS original_content_type text;
-- Claimed by the one request allowed to create the original's Mux asset.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS mux_ingest_claimed_at timestamptz;
-- Set when Mux or an ingest run reports a failure; cleared by a retry or success.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS mux_ingest_failed_at timestamptz;
-- Retries a person has asked for, which are capped.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS mux_ingest_retries integer NOT NULL DEFAULT 0;
