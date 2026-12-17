-- A generic store for workspace-wide settings. Each row is one setting, addressed by
-- (setting_category, key), holding a JSON document whose shape belongs to the code that owns
-- that setting, so a new setting is a new key rather than a new table or column.
--
-- A setting with no row is not an error: every caller names an implicit default that applies
-- until a value is saved, and a read of a missing row is a read of that default at version 0.
-- Rows are therefore only ever written by an edit, and `version` starts at 1 and advances by
-- one with every change. A writer names the version it read (0 when it read the default),
-- which is how concurrent edits are detected.
CREATE TABLE workspace_settings (
  setting_category TEXT NOT NULL CHECK (setting_category <> ''),
  key TEXT NOT NULL CHECK (key <> ''),
  value_json TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by_user_id_snapshot TEXT,
  PRIMARY KEY (setting_category, key)
);

-- workspace_admission_policy (0093) is replaced by the security/admission_rules setting. Its
-- default is the empty rule set that 0093 seeded, so only a policy that was edited carries over,
-- and it keeps its revision as its version.
INSERT INTO workspace_settings
  (setting_category, key, value_json, version, created_at, updated_at, updated_by_user_id_snapshot)
SELECT
  'security',
  'admission_rules',
  rules_json,
  CASE WHEN revision >= 1 THEN revision ELSE 1 END,
  COALESCE(updated_at, 0),
  COALESCE(updated_at, 0),
  updated_by_user_id_snapshot
FROM workspace_admission_policy
WHERE revision > 0
  OR rules_json <> '{"allowedGitHubUsers":[],"allowedEmails":[],"allowedEmailDomains":[],"allowedGitHubOrganizations":[]}';

DROP TABLE workspace_admission_policy;
