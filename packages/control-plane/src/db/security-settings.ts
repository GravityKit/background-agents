import {
  DEFAULT_SECURITY_SETTINGS,
  type SecuritySettings,
} from "@open-inspect/shared/types/security-settings";
import type { SqlDatabase } from "./sql-database";

interface SecuritySettingsRow {
  github_image_proxy_media_enabled: number;
}

/** The workspace's security settings: a single row, created on first save. */
export class SecuritySettingsStore {
  constructor(private readonly db: SqlDatabase) {}

  async get(): Promise<SecuritySettings> {
    const row = await this.db
      .prepare(
        "SELECT github_image_proxy_media_enabled FROM workspace_security_settings WHERE singleton_id = 1"
      )
      .first<SecuritySettingsRow>();
    if (!row) return { ...DEFAULT_SECURITY_SETTINGS };
    return { githubImageProxyMediaEnabled: row.github_image_proxy_media_enabled === 1 };
  }

  async set(settings: SecuritySettings): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO workspace_security_settings (singleton_id, github_image_proxy_media_enabled, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(singleton_id) DO UPDATE SET
           github_image_proxy_media_enabled = excluded.github_image_proxy_media_enabled,
           updated_at = excluded.updated_at`
      )
      .bind(settings.githubImageProxyMediaEnabled ? 1 : 0, Date.now())
      .run();
  }
}
