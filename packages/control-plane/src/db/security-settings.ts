import {
  DEFAULT_SECURITY_SETTINGS,
  securitySettingsSchema,
  type SecuritySettings,
} from "@open-inspect/shared/types/security-settings";
import type { SqlDatabase } from "./sql-database";

interface SecuritySettingsRow {
  media_access: string;
}

/** The workspace's security settings: a single row, created on first save. */
export class SecuritySettingsStore {
  constructor(private readonly db: SqlDatabase) {}

  async get(): Promise<SecuritySettings> {
    const row = await this.db
      .prepare("SELECT media_access FROM workspace_security_settings WHERE singleton_id = 1")
      .first<SecuritySettingsRow>();
    if (!row) return { ...DEFAULT_SECURITY_SETTINGS };
    // The column is constrained; an unrecognized value fails closed to the default.
    const parsed = securitySettingsSchema.safeParse({ mediaAccess: row.media_access });
    return parsed.success ? parsed.data : { ...DEFAULT_SECURITY_SETTINGS };
  }

  async set(settings: SecuritySettings): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO workspace_security_settings (singleton_id, media_access, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(singleton_id) DO UPDATE SET
           media_access = excluded.media_access,
           updated_at = excluded.updated_at`
      )
      .bind(settings.mediaAccess, Date.now())
      .run();
  }
}
