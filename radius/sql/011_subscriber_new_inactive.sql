-- Migration 011: import statuses. inactive = logs in like active (shown apart in the panel); new = imported but not
-- activated: radius_check rejects it until a plan is assigned (the app then sets it active).
ALTER TABLE subscribers DROP CONSTRAINT IF EXISTS subscribers_status_check;
ALTER TABLE subscribers
  ADD CONSTRAINT subscribers_status_check CHECK (status IN ('active', 'inactive', 'new', 'suspended', 'disabled'));
