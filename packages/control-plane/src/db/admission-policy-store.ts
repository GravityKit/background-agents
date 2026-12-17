import {
  type AdmissionRules,
  type StoredAdmissionPolicy,
} from "@open-inspect/shared/admission-settings";
import { BUILT_IN_ROLE_REGISTRY } from "@open-inspect/shared/rbac";
import { z } from "zod";
import type { SqlDatabase } from "./sql-database";
import { ADMISSION_RULES_SETTING } from "./workspace-setting-definitions";
import {
  currentWorkspaceSettingVersion,
  parseWorkspaceSetting,
  selectWorkspaceSetting,
  upsertWorkspaceSetting,
  WorkspaceSettingsStore,
  workspaceSettingIsUnchanged,
  type WorkspaceSetting,
} from "./workspace-settings-store";

const mutationStatusSchema = z.enum([
  "applied",
  "no_op",
  "actor_authorization_changed",
  "conflict",
]);

function toPolicy(setting: WorkspaceSetting<AdmissionRules>): StoredAdmissionPolicy {
  return {
    rules: setting.value,
    rulesJson: setting.valueJson,
    revision: setting.version,
    updatedAt: setting.updatedAt,
    updatedByUserId: setting.updatedByUserId,
  };
}

/**
 * The managed sign-in rules: the `security/admission_rules` workspace setting, read as the empty
 * rule set until saved, with audit-guarded, atomic whole-document replacement.
 */
export class AdmissionPolicyStore {
  private readonly settings: WorkspaceSettingsStore;

  constructor(private readonly db: SqlDatabase) {
    this.settings = new WorkspaceSettingsStore(db);
  }

  async get(): Promise<StoredAdmissionPolicy> {
    return toPolicy(await this.settings.get(ADMISSION_RULES_SETTING));
  }

  async replace(input: {
    before: StoredAdmissionPolicy;
    expectedRevision: number;
    rules: AdmissionRules;
    actorUserId: string;
    requestId: string;
    now: number;
    deploymentHash: string;
  }): Promise<{ status: z.infer<typeof mutationStatusSchema>; policy: StoredAdmissionPolicy }> {
    const rules = ADMISSION_RULES_SETTING.schema.parse(input.rules);
    const rulesJson = JSON.stringify(rules);
    const before = input.before;
    const unchanged = JSON.stringify(before.rules) === rulesJson;
    const auditId = crypto.randomUUID();
    const defaultJson = JSON.stringify(ADMISSION_RULES_SETTING.defaultValue());
    const preimage = workspaceSettingIsUnchanged(ADMISSION_RULES_SETTING, {
      value: before.rules,
      valueJson: before.rulesJson,
      version: before.revision,
      updatedAt: before.updatedAt,
      updatedByUserId: before.updatedByUserId,
    });
    const current = currentWorkspaceSettingVersion(ADMISSION_RULES_SETTING);
    const storedJson =
      "(SELECT value_json FROM workspace_settings WHERE setting_category = ? AND key = ?)";
    const storedParams = [ADMISSION_RULES_SETTING.category, ADMISSION_RULES_SETTING.key];
    // The decision and historical snapshot are captured before the update in the same transaction.
    // Fencing on the exact stored row, as well as the revision, prevents malformed out-of-band
    // state from being silently repaired by a management write.
    const results = await this.db.batch([
      this.db
        .prepare(
          `
        WITH decision(status) AS (SELECT CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM users u
            JOIN user_role_assignments assignment ON assignment.user_id = u.id
            JOIN roles r ON r.id = assignment.role_id
            WHERE u.id = ? AND u.suspended_at IS NULL AND r.is_system = 1 AND
              ((r.id = ? AND r.key = 'owner') OR (r.id = ? AND r.key = 'administrator'))
          ) THEN 'actor_authorization_changed'
          WHEN ? <> ? OR NOT (${preimage.sql}) THEN 'conflict'
          WHEN ? THEN 'no_op'
          ELSE 'applied' END)
        INSERT INTO authorization_audit_events
          (id, occurred_at, request_id, principal_kind, actor_user_id_snapshot,
           action, resource_type, resource_id, reason_code, operation_result, metadata_json)
        SELECT ?, ?, ?, 'user', ?, 'workspace.admission_policy_updated', 'admission_policy', 'workspace',
          status,
          CASE status WHEN 'applied' THEN 'applied' WHEN 'no_op' THEN 'no_op'
            WHEN 'actor_authorization_changed' THEN 'denied' ELSE 'rejected' END,
          json_object(
            'requested', json_object('expectedRevision', ?),
            'currentRevision', ${current.sql},
            'resultRevision', ${current.sql}
              + CASE WHEN status = 'applied' THEN 1 ELSE 0 END,
            'deploymentHash', ?,
            'before', json(COALESCE(${storedJson}, ?)),
            'after', json(CASE WHEN status = 'applied' THEN ?
              ELSE COALESCE(${storedJson}, ?) END)
          )
        FROM decision RETURNING reason_code AS status
      `
        )
        .bind(
          input.actorUserId,
          BUILT_IN_ROLE_REGISTRY.owner.id,
          BUILT_IN_ROLE_REGISTRY.administrator.id,
          input.expectedRevision,
          before.revision,
          ...preimage.params,
          unchanged ? 1 : 0,
          auditId,
          input.now,
          input.requestId,
          input.actorUserId,
          input.expectedRevision,
          ...current.params,
          ...current.params,
          input.deploymentHash,
          ...storedParams,
          defaultJson,
          rulesJson,
          ...storedParams,
          defaultJson
        ),
      upsertWorkspaceSetting(this.db, ADMISSION_RULES_SETTING, {
        valueJson: rulesJson,
        expectedVersion: input.expectedRevision,
        actorUserId: input.actorUserId,
        now: input.now,
        guard: {
          sql: "EXISTS (SELECT 1 FROM authorization_audit_events WHERE id = ? AND operation_result = 'applied')",
          params: [auditId],
        },
      }),
      selectWorkspaceSetting(this.db, ADMISSION_RULES_SETTING),
    ]);
    const status = mutationStatusSchema.parse(
      (results[0].results[0] as { status?: unknown })?.status
    );
    return {
      status,
      policy: toPolicy(parseWorkspaceSetting(ADMISSION_RULES_SETTING, results[2].results[0])),
    };
  }
}
