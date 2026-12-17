-- Workspace-wide security settings, edited by holders of security_settings.manage. One row,
-- created on first save; a missing row means every setting is at its (restrictive) default.
--
-- `media_access`: who may fetch session screenshots and videos without a browser session.
-- 'private' (default) admits only signed-in users with access to the session;
-- 'github-image-proxy' also admits GitHub's image proxy (camo), so media can be embedded in
-- GitHub PR and issue comments; 'public' admits anyone.
CREATE TABLE workspace_security_settings (
  singleton_id INTEGER PRIMARY KEY NOT NULL CHECK (singleton_id = 1),
  media_access TEXT NOT NULL DEFAULT 'private'
    CHECK (media_access IN ('private', 'github-image-proxy', 'public')),
  updated_at INTEGER NOT NULL
);
