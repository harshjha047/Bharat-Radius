-- Migration 013: per-router address pools (docs/design/per-router-ip-pools.md). A plan with an address type gets the
-- login router's default pool of that kind; plans without a type keep their ip_pool name exactly as before.
ALTER TABLE plans
  ADD COLUMN addr_type text CHECK (addr_type IN ('private_dynamic', 'public_dynamic'));
-- The router's default pool names (RouterOS /ip pool), synced from MongoDB ip_pools (default: true).
ALTER TABLE nas
  ADD COLUMN private_pool text,
  ADD COLUMN public_pool text;
