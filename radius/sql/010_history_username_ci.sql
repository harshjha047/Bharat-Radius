-- Migration 010: subscriber session and login history match the username ignoring case (as migration 005 does for
-- the login itself), so it needs an index on lower(username). Building it blocks new accounting and login-log rows
-- for as long as it takes: upgrade large installations off-peak.
CREATE INDEX IF NOT EXISTS radacct_user_ci_start_idx ON radacct (tenant_id, lower(username), acctstarttime DESC);
CREATE INDEX IF NOT EXISTS radpostauth_user_ci_idx ON radpostauth (tenant_id, lower(username), authdate DESC);
