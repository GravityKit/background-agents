-- Personal MCP servers. A server is either shared (loaded into every session it applies to) or
-- personal: listed for, managed by and loaded only into sessions owned by owner_user_id. The
-- store requires owner_user_id on personal rows. Existing rows stay shared.
ALTER TABLE mcp_servers
  ADD COLUMN owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE mcp_servers
  ADD COLUMN visibility TEXT NOT NULL DEFAULT 'shared'
  CHECK (visibility IN ('shared', 'personal'));

CREATE INDEX idx_mcp_servers_owner
  ON mcp_servers(owner_user_id)
  WHERE owner_user_id IS NOT NULL;
