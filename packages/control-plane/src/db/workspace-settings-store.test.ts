import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { applyMigrations } from "../node/migrate";
import { createNodeSqlDatabase } from "../node/sqlite-database";
import type { SqlDatabase } from "./sql-database";
import { ADMISSION_RULES_SETTING } from "./workspace-setting-definitions";
import {
  defineWorkspaceSetting,
  parseWorkspaceSetting,
  WorkspaceSettingsStore,
} from "./workspace-settings-store";

const migrations = fileURLToPath(
  new NodeURL("../../../../terraform/d1/migrations", import.meta.url)
);

const EXAMPLE = defineWorkspaceSetting({
  category: "example",
  key: "limits",
  schema: z.strictObject({ max: z.number().int(), labels: z.array(z.string()) }),
  defaultValue: () => ({ max: 5, labels: [] }),
});

const OTHER = defineWorkspaceSetting({
  category: "example",
  key: "other",
  schema: z.boolean(),
  defaultValue: () => false,
});

describe("WorkspaceSettingsStore (Node SQLite)", () => {
  let sqlite: DatabaseSync;
  let db: SqlDatabase;
  let store: WorkspaceSettingsStore;

  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite, migrations);
    db = createNodeSqlDatabase(sqlite);
    store = new WorkspaceSettingsStore(db);
  });
  afterEach(() => sqlite.close());

  it("returns the implicit default at version 0 when nothing is saved", async () => {
    expect(await store.get(EXAMPLE)).toEqual({
      value: { max: 5, labels: [] },
      valueJson: null,
      version: 0,
      updatedAt: null,
      updatedByUserId: null,
    });
  });

  it("hands each reader its own copy of the default", async () => {
    const first = await store.get(EXAMPLE);
    first.value.labels.push("mutated");
    expect((await store.get(EXAMPLE)).value.labels).toEqual([]);
  });

  it("rejects a default that does not satisfy its own schema", () => {
    expect(() =>
      defineWorkspaceSetting({
        ...EXAMPLE,
        key: "bad",
        defaultValue: () => ({ max: "x" }) as never,
      })
    ).toThrow();
  });

  it("creates a row at version 1, then advances the version on each change", async () => {
    expect(
      await store.put(EXAMPLE, {
        value: { max: 9, labels: ["a"] },
        expectedVersion: 0,
        actorUserId: "editor",
        now: 100,
      })
    ).toEqual({
      status: "applied",
      setting: {
        value: { max: 9, labels: ["a"] },
        valueJson: '{"max":9,"labels":["a"]}',
        version: 1,
        updatedAt: 100,
        updatedByUserId: "editor",
      },
    });
    const second = await store.put(EXAMPLE, {
      value: { max: 10, labels: [] },
      expectedVersion: 1,
      actorUserId: "other-editor",
      now: 200,
    });
    expect(second).toMatchObject({
      status: "applied",
      setting: { version: 2, updatedAt: 200, updatedByUserId: "other-editor" },
    });
    expect(sqlite.prepare("SELECT created_at, updated_at FROM workspace_settings").get()).toEqual({
      created_at: 100,
      updated_at: 200,
    });
  });

  it.each([
    ["creating over an existing row", 0, 1],
    ["updating from a stale version", 1, 2],
    ["updating a row that does not exist", 3, 0],
  ])("reports a conflict and keeps the stored value when %s", async (_name, expected, stored) => {
    if (stored > 0)
      for (let version = 0; version < stored; version += 1)
        await store.put(EXAMPLE, {
          value: { max: version, labels: [] },
          expectedVersion: version,
          actorUserId: null,
          now: 1,
        });
    const before = await store.get(EXAMPLE);
    const result = await store.put(EXAMPLE, {
      value: { max: 99, labels: [] },
      expectedVersion: expected,
      actorUserId: null,
      now: 2,
    });
    expect(result.status).toBe("conflict");
    expect(result.setting).toEqual(before);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM workspace_settings").get()).toEqual({
      n: stored > 0 ? 1 : 0,
    });
  });

  it("validates a value before writing it", async () => {
    await expect(
      store.put(EXAMPLE, {
        value: { max: 1.5, labels: [] },
        expectedVersion: 0,
        actorUserId: null,
        now: 1,
      })
    ).rejects.toThrow();
    expect((await store.get(EXAMPLE)).version).toBe(0);
  });

  it("keeps settings independent by category and key", async () => {
    await store.put(EXAMPLE, {
      value: { max: 1, labels: [] },
      expectedVersion: 0,
      actorUserId: null,
      now: 1,
    });
    expect((await store.get(OTHER)).version).toBe(0);
    expect(
      (await store.put(OTHER, { value: true, expectedVersion: 0, actorUserId: null, now: 2 }))
        .status
    ).toBe("applied");
    expect((await store.get(EXAMPLE)).version).toBe(1);
    expect((await store.get(OTHER)).value).toBe(true);
  });

  it("stores a null actor, e.g. for system writes", async () => {
    await store.put(OTHER, { value: true, expectedVersion: 0, actorUserId: null, now: 1 });
    expect((await store.get(OTHER)).updatedByUserId).toBeNull();
  });

  it("refuses an empty category or key", () => {
    const insert = (category: string, key: string) =>
      sqlite
        .prepare(
          "INSERT INTO workspace_settings (setting_category, key, value_json, version, created_at, updated_at) VALUES (?, ?, '1', 1, 1, 1)"
        )
        .run(category, key);
    expect(() => insert("", "k")).toThrow();
    expect(() => insert("c", "")).toThrow();
  });

  describe("parseWorkspaceSetting", () => {
    const row = {
      value_json: '{"max":1,"labels":[]}',
      version: 3,
      updated_at: 10,
      updated_by_user_id_snapshot: "editor",
    };

    it("preserves the raw stored JSON alongside the validated value", () => {
      const valueJson = JSON.stringify({ max: 1, labels: ["x"] }, null, 2);
      expect(parseWorkspaceSetting(EXAMPLE, { ...row, value_json: valueJson })).toEqual({
        value: { max: 1, labels: ["x"] },
        valueJson,
        version: 3,
        updatedAt: 10,
        updatedByUserId: "editor",
      });
    });

    it.each([
      { value_json: "broken" },
      { value_json: "{}" },
      { value_json: '{"max":1,"labels":[],"extra":true}' },
      { version: 0 },
      { version: -1 },
      { version: 1.5 },
      { version: Number.MAX_SAFE_INTEGER + 1 },
      { updated_at: -1 },
      { updated_at: null },
      { updated_at: "10" },
      { updated_by_user_id_snapshot: "" },
      { updated_by_user_id_snapshot: 10 },
      { updated_by_user_id_snapshot: undefined },
    ])("fails closed on invalid stored fields %j", (invalid) => {
      expect(() => parseWorkspaceSetting(EXAMPLE, { ...row, ...invalid })).toThrow();
    });
  });

  it("names the admission rules setting under the security category", () => {
    expect(ADMISSION_RULES_SETTING).toMatchObject({
      category: "security",
      key: "admission_rules",
    });
  });
});
