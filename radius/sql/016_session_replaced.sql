-- Migration 016: old sessions replaced by a new one from the same device (radius_acct), which the worker still has
-- to ask the router to disconnect. A row is taken once; a session that stays alive is queued again by its next Interim.
CREATE TABLE sessions_to_disconnect (radacctid bigint PRIMARY KEY);
