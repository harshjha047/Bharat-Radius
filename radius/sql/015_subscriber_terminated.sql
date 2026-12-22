-- Migration 015: status terminated (service ended). radius_check rejects it until staff activate the account.
ALTER TABLE subscribers DROP CONSTRAINT IF EXISTS subscribers_status_check;
ALTER TABLE subscribers
  ADD CONSTRAINT subscribers_status_check
  CHECK (status IN ('active', 'inactive', 'new', 'suspended', 'disabled', 'terminated'));
