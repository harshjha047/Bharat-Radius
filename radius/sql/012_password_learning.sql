-- Migration 012: password learning at login (docs/design/password-learning.md). A `pending` subscriber has no
-- password yet; during its reseller's learning window a PAP login from one of that reseller's routers supplies it.
ALTER TABLE subscribers ALTER COLUMN password_enc DROP NOT NULL;
ALTER TABLE subscribers
  ADD COLUMN pw_state text NOT NULL DEFAULT 'set' CHECK (pw_state IN ('set', 'pending', 'learned')),
  ADD COLUMN learn_epoch integer NOT NULL DEFAULT 0,
  ADD COLUMN reseller_ext char(24);
ALTER TABLE subscribers ADD CONSTRAINT subscribers_pw_chk CHECK (pw_state = 'pending' OR password_enc IS NOT NULL);
-- Owning reseller of the router (NULL = the ISP's own).
ALTER TABLE nas ADD COLUMN reseller_ext char(24);

-- One open window per reseller (synced from MongoDB; deleted when ended).
CREATE TABLE learn_windows (
  reseller_ext char(24) PRIMARY KEY,
  tenant_id    integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  mode         text NOT NULL CHECK (mode IN ('confirm', 'trust_first')),
  until        timestamptz NOT NULL
);

-- Candidates (confirm), learned passwords (trust_first) and refusals (limited). pw_enc is wiped once decided.
CREATE TABLE password_learn (
  id            bigserial PRIMARY KEY,
  tenant_id     integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subscriber_id bigint NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
  external_id   char(24),
  username      text NOT NULL,
  nas           inet NOT NULL,
  mode          text NOT NULL CHECK (mode IN ('confirm', 'trust_first')),
  epoch         integer NOT NULL,
  pw_enc        bytea,
  pw_digest     bytea,
  calling       text,
  state         text NOT NULL CHECK (state IN ('candidate', 'checking', 'confirmed', 'learned', 'discarded', 'limited')),
  reason        text,
  lease_until   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_at    timestamptz,
  copied_at     timestamptz
);
CREATE INDEX password_learn_sub_idx ON password_learn (subscriber_id, created_at);
CREATE INDEX password_learn_state_idx ON password_learn (state, created_at);
CREATE INDEX password_learn_nas_idx ON password_learn (nas, created_at);
