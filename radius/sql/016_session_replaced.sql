-- Migration 016: old sessions replaced by a new one from the same device (radius_acct), which the worker still has
-- to ask the router to disconnect. A row is taken once; a session that stays alive is queued again by its next Interim.
CREATE TABLE sessions_to_disconnect (radacctid bigint PRIMARY KEY);

-- One row per session replaced, for the limit in radius_may_replace. Kept apart from radacct, where the old session's
-- own Stop overwrites the cause. Rows older than a day are deleted by maint.sh partitions.
CREATE TABLE session_replacements (
  tenant_id   integer NOT NULL,
  username    text NOT NULL,
  device      text NOT NULL,
  replaced_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX session_replacements_idx ON session_replacements (tenant_id, username, device, replaced_at);
