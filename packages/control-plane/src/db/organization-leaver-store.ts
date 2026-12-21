import { BUILT_IN_ROLE_REGISTRY } from "@open-inspect/shared/rbac";
import { z } from "zod";
import type { SqlDatabase } from "./sql-database";

const OWNER_ROLE_ID = BUILT_IN_ROLE_REGISTRY.owner.id;

/** The service name recorded on audit rows this sweep writes. */
export const ORGANIZATION_SWEEP_SERVICE = "github-organization-sweep";

const candidateRowSchema = z.object({
  user_id: z.string(),
  github_user_id: z.string(),
  github_login: z.string().nullable(),
  email: z.string().nullable(),
  email_verified: z.union([z.number(), z.boolean()]).nullable(),
  is_owner: z.union([z.number(), z.boolean()]),
});

/** An unsuspended workspace member who signs in with GitHub. */
export interface OrganizationSweepCandidate {
  userId: string;
  /** GitHub's numeric account id, which survives a login rename. */
  githubUserId: string;
  githubLogin: string | null;
  /** Only a verified address, since only a verified one can satisfy an email rule. */
  verifiedEmail: string | null;
  isOwner: boolean;
}

export type LeaverSuspensionStatus = "applied" | "no_op" | "member_not_found" | "owner_conflict";

const suspensionStatusSchema = z.object({
  status: z.enum(["applied", "no_op", "member_not_found", "owner_conflict"]),
});

/** Reads sweep candidates and suspends members who left every admitting organization. */
export class OrganizationLeaverStore {
  constructor(private readonly db: SqlDatabase) {}

  async listCandidates(): Promise<OrganizationSweepCandidate[]> {
    const { results } = await this.db
      .prepare(
        `SELECT u.id AS user_id, ui.provider_user_id AS github_user_id,
                ui.provider_login AS github_login, u.email, u.email_verified,
                EXISTS (
                  SELECT 1 FROM user_role_assignments ura
                  WHERE ura.user_id = u.id AND ura.role_id = ?
                ) AS is_owner
           FROM users u
           JOIN user_identities ui ON ui.user_id = u.id AND ui.provider = 'github'
          WHERE u.suspended_at IS NULL
            AND EXISTS (SELECT 1 FROM user_role_assignments ura WHERE ura.user_id = u.id)
          ORDER BY u.id`
      )
      .bind(OWNER_ROLE_ID)
      .all();
    return results.map((raw) => {
      const row = candidateRowSchema.parse(raw);
      return {
        userId: row.user_id,
        githubUserId: row.github_user_id,
        githubLogin: row.github_login,
        verifiedEmail: row.email && Boolean(row.email_verified) ? row.email : null,
        isOwner: Boolean(row.is_owner),
      };
    });
  }

  /**
   * Suspends one member and ends their browser sessions, with an audit row naming
   * this sweep as the actor. Owners are refused rather than suspended: losing the
   * last owner to an automated job would lock everyone out of the settings that
   * could undo it, so an owner who left is reported for a person to handle.
   */
  async suspendLeaver(input: {
    targetUserId: string;
    organizations: readonly string[];
    requestId: string;
    now: number;
  }): Promise<LeaverSuspensionStatus> {
    const target = input.targetUserId;
    const eligible = {
      sql: `EXISTS (SELECT 1 FROM users WHERE id = ? AND suspended_at IS NULL)
            AND NOT EXISTS (
              SELECT 1 FROM user_role_assignments
              WHERE user_id = ? AND role_id = ?
            )`,
      values: [target, target, OWNER_ROLE_ID],
    };
    const metadata = (before: boolean, after: boolean) =>
      JSON.stringify({
        before: { suspended: before },
        requested: { suspended: true, organizations: [...input.organizations] },
        after: { suspended: after },
      });
    const [audit] = await this.db.batch([
      this.db
        .prepare(
          `WITH decision(status) AS (
             SELECT CASE
               WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = ?) THEN 'member_not_found'
               WHEN (SELECT suspended_at FROM users WHERE id = ?) IS NOT NULL THEN 'no_op'
               WHEN EXISTS (
                 SELECT 1 FROM user_role_assignments WHERE user_id = ? AND role_id = ?
               ) THEN 'owner_conflict'
               ELSE 'applied'
             END
           )
           INSERT INTO authorization_audit_events
             (id, occurred_at, request_id, principal_kind, actor_user_id_snapshot,
              actor_service_snapshot, action, resource_type, resource_id,
              target_user_id_snapshot, reason_code, operation_result, metadata_json)
           SELECT ?, ?, ?, 'service', NULL, ?, 'workspace.member_status_updated', 'user', ?, ?,
             CASE status
               WHEN 'applied' THEN 'github_organization_membership_lost'
               WHEN 'no_op' THEN 'member_status_unchanged'
               ELSE status
             END,
             CASE status WHEN 'applied' THEN 'applied' WHEN 'no_op' THEN 'no_op' ELSE 'rejected' END,
             CASE status
               WHEN 'applied' THEN ?
               WHEN 'no_op' THEN ?
               ELSE ?
             END
           FROM decision
           RETURNING CASE reason_code
             WHEN 'github_organization_membership_lost' THEN 'applied'
             WHEN 'member_status_unchanged' THEN 'no_op'
             ELSE reason_code
           END AS status`
        )
        .bind(
          target,
          target,
          target,
          OWNER_ROLE_ID,
          crypto.randomUUID(),
          input.now,
          input.requestId,
          ORGANIZATION_SWEEP_SERVICE,
          target,
          target,
          metadata(false, true),
          metadata(true, true),
          metadata(false, false)
        ),
      this.db
        .prepare(`DELETE FROM auth_sessions WHERE userId = ? AND ${eligible.sql}`)
        .bind(target, ...eligible.values),
      this.db
        .prepare(
          `UPDATE users SET suspended_at = ?, updated_at = ? WHERE id = ? AND ${eligible.sql}`
        )
        .bind(input.now, input.now, target, ...eligible.values),
    ]);
    return suspensionStatusSchema.parse(audit?.results[0]).status;
  }
}
