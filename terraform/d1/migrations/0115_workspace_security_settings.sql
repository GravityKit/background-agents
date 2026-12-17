-- Workspace-wide security settings, edited by holders of security_settings.manage. One row,
-- created on first save; a missing row means every setting is at its (restrictive) default.
--
-- `github_image_proxy_media_enabled`: whether session screenshots and videos are served without
-- a browser session to GitHub's image proxy (camo), so they can be embedded in PR and issue
-- comments. Off by default.
CREATE TABLE workspace_security_settings (
  singleton_id INTEGER PRIMARY KEY NOT NULL CHECK (singleton_id = 1),
  github_image_proxy_media_enabled INTEGER NOT NULL DEFAULT 0 CHECK (github_image_proxy_media_enabled IN (0, 1)),
  updated_at INTEGER NOT NULL
);
