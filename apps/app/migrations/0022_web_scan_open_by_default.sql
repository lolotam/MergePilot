-- 0022_web_scan_open_by_default.sql
-- Enable the website security scanner and alert switch by default, and store
-- durable action metadata on alert reservations for crash/timeout reconciliation.

ALTER TABLE web_scan_settings
  ALTER COLUMN paused SET DEFAULT false,
  ALTER COLUMN alerts_enabled SET DEFAULT true;

UPDATE web_scan_settings
SET paused = false,
    alerts_enabled = true,
    updated_at = now()
WHERE id = '0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0'::uuid;

ALTER TABLE web_scan_alerts
  ADD COLUMN IF NOT EXISTS action_kind text NULL
    CHECK (
      action_kind IS NULL
      OR action_kind IN ('open-issue', 'fixed-comment', 'resolved-by-exception-comment')
    ),
  ADD COLUMN IF NOT EXISTS payload jsonb NULL;
