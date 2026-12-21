-- Migration 014: fixed public IPs (docs/design/per-router-ip-pools.md, part b). A public_fixed plan gets the
-- subscriber's assigned address (static_ip) only through the router whose fixed pool it came from.
ALTER TABLE plans DROP CONSTRAINT IF EXISTS plans_addr_type_check;
ALTER TABLE plans
  ADD CONSTRAINT plans_addr_type_check CHECK (addr_type IN ('private_dynamic', 'public_dynamic', 'public_fixed'));
-- MongoDB nas_devices id of the router the fixed address is routed to (NULL: hand-typed static IP, any router).
ALTER TABLE subscribers ADD COLUMN fixed_nas_ext char(24);
