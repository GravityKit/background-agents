import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ORGANIZATION_SWEEP_SERVICE,
  OrganizationLeaverStore,
} from "../../src/db/organization-leaver-store";
import { cleanD1Tables } from "./cleanup";
import { sqlDatabase } from "./helpers";
import { insertAuthSession, insertCanonicalUser, insertIdentity } from "./identity-seed-helpers";

async function seedMember(id: string, githubId: string, role = "role_builtin_member") {
  await insertCanonicalUser({ id, email: `${id}@example.com`, emailVerified: 1 });
  await insertIdentity({
    id: `identity-${id}`,
    userId: id,
    provider: "github",
    providerUserId: githubId,
  });
  await env.DB.prepare(
    "INSERT INTO user_role_assignments (user_id, role_id) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET role_id = excluded.role_id"
  )
    .bind(id, role)
    .run();
  await insertAuthSession({ id: `session-${id}`, userId: id });
}

beforeEach(cleanD1Tables);
afterEach(cleanD1Tables);

describe("OrganizationLeaverStore (D1)", () => {
  it("lists unsuspended GitHub members with their owner flag", async () => {
    await seedMember("alice", "101", "role_builtin_owner");
    await seedMember("bob", "102");
    await insertCanonicalUser({ id: "no-github", email: null });

    const candidates = await new OrganizationLeaverStore(sqlDatabase(env.DB)).listCandidates();

    expect(candidates).toEqual([
      expect.objectContaining({ userId: "alice", githubUserId: "101", isOwner: true }),
      expect.objectContaining({
        userId: "bob",
        githubUserId: "102",
        isOwner: false,
        verifiedEmail: "bob@example.com",
      }),
    ]);
  });

  it("suspends a leaver, ends their sessions and records a service audit row", async () => {
    await seedMember("bob", "102");
    const store = new OrganizationLeaverStore(sqlDatabase(env.DB));
    const input = { targetUserId: "bob", organizations: ["acme"], requestId: "req-1", now: 5_000 };

    expect(await store.suspendLeaver(input)).toBe("applied");
    expect(await store.suspendLeaver(input)).toBe("no_op");

    const user = await env.DB.prepare("SELECT suspended_at FROM users WHERE id = 'bob'").first();
    expect(user?.suspended_at).toBe(5_000);
    const sessions = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM auth_sessions WHERE userId = 'bob'"
    ).first();
    expect(sessions?.n).toBe(0);
    const audits = await env.DB.prepare(
      `SELECT principal_kind, actor_service_snapshot, operation_result, metadata_json
         FROM authorization_audit_events
        WHERE action = 'workspace.member_status_updated' ORDER BY rowid`
    ).all();
    expect(JSON.parse(audits.results[0]!.metadata_json as string)).toEqual({
      before: { suspended: false },
      requested: { suspended: true, organizations: ["acme"] },
      after: { suspended: true },
    });
    expect(audits.results.map(({ metadata_json: _, ...row }) => row)).toEqual([
      {
        principal_kind: "service",
        actor_service_snapshot: ORGANIZATION_SWEEP_SERVICE,
        operation_result: "applied",
      },
      {
        principal_kind: "service",
        actor_service_snapshot: ORGANIZATION_SWEEP_SERVICE,
        operation_result: "no_op",
      },
    ]);
    expect(await store.listCandidates()).toEqual([]);
  });

  it("refuses to suspend an owner and leaves their sessions alone", async () => {
    await seedMember("alice", "101", "role_builtin_owner");
    const store = new OrganizationLeaverStore(sqlDatabase(env.DB));

    expect(
      await store.suspendLeaver({
        targetUserId: "alice",
        organizations: ["acme"],
        requestId: "r",
        now: 1,
      })
    ).toBe("owner_conflict");

    const user = await env.DB.prepare("SELECT suspended_at FROM users WHERE id = 'alice'").first();
    expect(user?.suspended_at).toBeNull();
    const sessions = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM auth_sessions WHERE userId = 'alice'"
    ).first();
    expect(sessions?.n).toBe(1);
  });
});
