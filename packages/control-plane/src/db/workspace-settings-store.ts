import { z } from "zod";
import type { SqlDatabase, SqlStatement } from "./sql-database";

/**
 * One workspace-wide setting: where it lives in `workspace_settings`, the shape of its JSON
 * value, and the value that applies while nothing has been saved.
 */
export interface WorkspaceSettingDefinition<T> {
  readonly category: string;
  readonly key: string;
  readonly schema: z.ZodType<T>;
  /** Called per read, so callers never share a mutable default. */
  readonly defaultValue: () => T;
}

/** Fails at definition time, rather than on first read, if the default breaks its own schema. */
export function defineWorkspaceSetting<T>(
  definition: WorkspaceSettingDefinition<T>
): WorkspaceSettingDefinition<T> {
  definition.schema.parse(definition.defaultValue());
  return definition;
}

export interface WorkspaceSetting<T> {
  value: T;
  /** The stored document exactly as written, for preimage fences; null while the default applies. */
  valueJson: string | null;
  /** 0 while the default applies, otherwise the row version. */
  version: number;
  updatedAt: number | null;
  updatedByUserId: string | null;
}

const storedRowSchema = z.object({
  value_json: z.string(),
  version: z.number().int().positive().safe(),
  updated_at: z.number().int().nonnegative().safe(),
  updated_by_user_id_snapshot: z.string().min(1).nullable(),
});

/**
 * A missing row is the setting's default; a present row that does not parse throws, so callers
 * fail closed rather than quietly reverting to the default.
 */
export function parseWorkspaceSetting<T>(
  definition: WorkspaceSettingDefinition<T>,
  row: unknown
): WorkspaceSetting<T> {
  if (row === null || row === undefined) {
    return {
      value: definition.defaultValue(),
      valueJson: null,
      version: 0,
      updatedAt: null,
      updatedByUserId: null,
    };
  }
  const stored = storedRowSchema.parse(row);
  return {
    value: definition.schema.parse(JSON.parse(stored.value_json)),
    valueJson: stored.value_json,
    version: stored.version,
    updatedAt: stored.updated_at,
    updatedByUserId: stored.updated_by_user_id_snapshot,
  };
}

/** A SQL boolean expression and the values bound to its placeholders, in order. */
export interface SqlCondition {
  sql: string;
  params: unknown[];
}

/** The SQL that reads a setting's row; pair it with `parseWorkspaceSetting`. */
export function selectWorkspaceSetting(
  db: SqlDatabase,
  definition: WorkspaceSettingDefinition<unknown>
): SqlStatement {
  return db
    .prepare(
      `SELECT value_json, version, updated_at, updated_by_user_id_snapshot
       FROM workspace_settings WHERE setting_category = ? AND key = ?`
    )
    .bind(definition.category, definition.key);
}

/** True when the stored row is exactly `setting`, or when there is no row and `setting` is the default. */
export function workspaceSettingIsUnchanged(
  definition: WorkspaceSettingDefinition<unknown>,
  setting: WorkspaceSetting<unknown>
): SqlCondition {
  if (setting.valueJson === null) {
    return {
      sql: "NOT EXISTS (SELECT 1 FROM workspace_settings WHERE setting_category = ? AND key = ?)",
      params: [definition.category, definition.key],
    };
  }
  return {
    sql: `EXISTS (SELECT 1 FROM workspace_settings
      WHERE setting_category = ? AND key = ? AND version = ? AND value_json = ?
        AND updated_at = ? AND updated_by_user_id_snapshot IS ?)`,
    params: [
      definition.category,
      definition.key,
      setting.version,
      setting.valueJson,
      setting.updatedAt,
      setting.updatedByUserId,
    ],
  };
}

/** Version of the stored row, or 0 when it is absent. */
export function currentWorkspaceSettingVersion(
  definition: WorkspaceSettingDefinition<unknown>
): SqlCondition {
  return {
    sql: "COALESCE((SELECT version FROM workspace_settings WHERE setting_category = ? AND key = ?), 0)",
    params: [definition.category, definition.key],
  };
}

/**
 * Inserts the setting, or replaces its value and advances its version by one, but only while the
 * stored version is `expectedVersion` (0 meaning no row) and `guard`, when given, holds. Changes
 * nothing otherwise. Callers that must write an audit record in the same transaction pass a guard
 * that checks it and run this inside the same `batch`.
 */
export function upsertWorkspaceSetting(
  db: SqlDatabase,
  definition: WorkspaceSettingDefinition<unknown>,
  input: {
    valueJson: string;
    expectedVersion: number;
    actorUserId: string | null;
    now: number;
    guard?: SqlCondition;
  }
): SqlStatement {
  const version = currentWorkspaceSettingVersion(definition);
  const guard = input.guard ?? { sql: "1 = 1", params: [] };
  return db
    .prepare(
      `INSERT INTO workspace_settings
         (setting_category, key, value_json, version, created_at, updated_at, updated_by_user_id_snapshot)
       SELECT ?, ?, ?, 1, ?, ?, ?
       WHERE (${guard.sql}) AND ${version.sql} = ?
       ON CONFLICT (setting_category, key) DO UPDATE SET
         value_json = excluded.value_json,
         version = workspace_settings.version + 1,
         updated_at = excluded.updated_at,
         updated_by_user_id_snapshot = excluded.updated_by_user_id_snapshot`
    )
    .bind(
      definition.category,
      definition.key,
      input.valueJson,
      input.now,
      input.now,
      input.actorUserId,
      ...guard.params,
      ...version.params,
      input.expectedVersion
    );
}

/**
 * Reads and writes workspace settings. Reading takes the definition, so a setting nobody has
 * saved comes back as its implicit default rather than as an absence the caller must handle.
 */
export class WorkspaceSettingsStore {
  constructor(private readonly db: SqlDatabase) {}

  async get<T>(definition: WorkspaceSettingDefinition<T>): Promise<WorkspaceSetting<T>> {
    return parseWorkspaceSetting(
      definition,
      await selectWorkspaceSetting(this.db, definition).first()
    );
  }

  /** Compare-and-set on the version the caller read; `conflict` leaves the stored value alone. */
  async put<T>(
    definition: WorkspaceSettingDefinition<T>,
    input: { value: T; expectedVersion: number; actorUserId: string | null; now: number }
  ): Promise<{ status: "applied" | "conflict"; setting: WorkspaceSetting<T> }> {
    const valueJson = JSON.stringify(definition.schema.parse(input.value));
    const [write, read] = await this.db.batch([
      upsertWorkspaceSetting(this.db, definition, {
        valueJson,
        expectedVersion: input.expectedVersion,
        actorUserId: input.actorUserId,
        now: input.now,
      }),
      selectWorkspaceSetting(this.db, definition),
    ]);
    return {
      status: write!.meta.changes > 0 ? "applied" : "conflict",
      setting: parseWorkspaceSetting(definition, read!.results[0]),
    };
  }
}
