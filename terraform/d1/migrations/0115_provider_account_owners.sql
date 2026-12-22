-- Personal provider accounts. A subscription account is either shared (every member may select it,
-- and it may be a provider default) or personal: usable and manageable only by owner_user_id. The
-- store requires owner_user_id on personal rows; API key rows stay shared. Existing rows keep the
-- previous behaviour by defaulting to shared.
ALTER TABLE model_provider_accounts
  ADD COLUMN owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE model_provider_accounts
  ADD COLUMN visibility TEXT NOT NULL DEFAULT 'shared'
  CHECK (visibility IN ('shared', 'personal'));

CREATE INDEX idx_model_provider_accounts_owner
  ON model_provider_accounts(owner_user_id)
  WHERE owner_user_id IS NOT NULL;

-- A create authorization (device or authorization-code flow) records the visibility the new
-- account gets when the provider completes; its owner is the authorization's user_id. Null on
-- reconnects and on rows written before this migration, which create shared accounts as before.
ALTER TABLE model_provider_account_authorizations
  ADD COLUMN account_visibility TEXT
  CHECK (account_visibility IS NULL OR account_visibility IN ('shared', 'personal'));
