import { describe, expect, it, vi } from "vitest";
import type { OrganizationSweepCandidate } from "../../db/organization-leaver-store";
import type { Logger } from "../../logger";
import {
  GitHubOrganizationDirectory,
  OrganizationMembershipSweep,
  type OrganizationDirectory,
  type OrganizationLeaverPersistence,
  type OrganizationSweepPolicy,
} from "./organization-membership-sweep";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

function member(id: number, overrides: Partial<OrganizationSweepCandidate> = {}) {
  return {
    userId: `user-${id}`,
    githubUserId: String(id),
    githubLogin: `login-${id}`,
    verifiedEmail: null,
    isOwner: false,
    ...overrides,
  } satisfies OrganizationSweepCandidate;
}

function policy(overrides: Partial<OrganizationSweepPolicy["rules"]> = {}, allowAll = false) {
  return async (): Promise<OrganizationSweepPolicy> => ({
    rules: {
      allowedGitHubUsers: [],
      allowedEmails: [],
      allowedEmailDomains: [],
      allowedGitHubOrganizations: ["acme"],
      ...overrides,
    },
    unsafeAllowAllUsers: allowAll,
  });
}

function directory(members: Record<string, number[]>): OrganizationDirectory {
  return {
    async listMemberIds(organization) {
      const ids = members[organization];
      if (!ids) throw new Error("not found");
      return new Set(ids.map(String));
    },
  };
}

function store(candidates: OrganizationSweepCandidate[]) {
  const suspendLeaver = vi.fn<OrganizationLeaverPersistence["suspendLeaver"]>(
    async () => "applied"
  );
  return { listCandidates: async () => candidates, suspendLeaver };
}

/** Ten members; the ones listed in `left` are in no organization. */
function workspace(left: number[] = []) {
  const all = Array.from({ length: 10 }, (_, i) => member(i + 1));
  const stay = all.map((m) => Number(m.githubUserId)).filter((id) => !left.includes(id));
  return { all, stay };
}

describe("OrganizationMembershipSweep", () => {
  it("suspends a member who is in no admitting organization, and nobody else", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: null, candidates: 10, leavers: 1, suspended: 1 });
    expect(persistence.suspendLeaver).toHaveBeenCalledExactlyOnceWith({
      targetUserId: "user-3",
      organizations: ["acme"],
      requestId: "req-1",
      now: 5_000,
    });
  });

  it("counts membership in any admitting organization", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubOrganizations: ["acme", "acme-labs"] }),
      directory({ acme: stay, "acme-labs": [3] }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result.leavers).toBe(0);
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("keeps a member another admission rule still admits", async () => {
    const all = [
      ...workspace().all.slice(0, 7),
      member(8, { githubLogin: "Contractor" }),
      member(9, { verifiedEmail: "pat@partner.example" }),
      member(10, { verifiedEmail: "sam@vendor.example" }),
    ];
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({
        allowedGitHubUsers: ["contractor"],
        allowedEmails: ["pat@partner.example"],
        allowedEmailDomains: ["vendor.example"],
      }),
      directory({ acme: [1, 2, 3, 4, 5, 6, 7] }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ candidates: 7, leavers: 0 });
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("never suspends an owner, and reports one who left", async () => {
    const { stay } = workspace([1]);
    const all = workspace().all.map((m, i) => (i === 0 ? { ...m, isOwner: true } : m));
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ leavers: 1, suspended: 0, ownersLeft: 1 });
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it.each([
    [
      "no admitting organization is configured",
      policy({ allowedGitHubOrganizations: [] }),
      "no_organizations",
    ],
    ["every user is allowed", policy({}, true), "allow_all"],
    [
      "the policy cannot be read",
      async () => Promise.reject(new Error("db down")),
      "policy_unavailable",
    ],
  ] as const)("suspends nobody when %s", async (_, sweepPolicy, reason) => {
    const persistence = store(workspace().all);

    const result = await new OrganizationMembershipSweep(
      sweepPolicy,
      directory({ acme: [] }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result.skipped).toBe(reason);
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("suspends nobody when the GitHub App is not configured", async () => {
    const persistence = store(workspace().all);

    const result = await new OrganizationMembershipSweep(policy(), null, persistence, log).run(
      5_000,
      "req-1"
    );

    expect(result.skipped).toBe("directory_unavailable");
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("suspends nobody when any admitting organization cannot be listed", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubOrganizations: ["acme", "gone"] }),
      directory({ acme: stay }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result.skipped).toBe("organization_unavailable");
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("suspends nobody when the result looks like a listing that lost its permission", async () => {
    const { all, stay } = workspace([2, 3, 4]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: "too_many_leavers", leavers: 3 });
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("carries on past a member it cannot suspend", async () => {
    const { all, stay } = workspace([3, 4]);
    const persistence = store(all);
    persistence.suspendLeaver.mockRejectedValueOnce(new Error("busy"));

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ suspended: 1, errored: 1 });
  });
});

describe("GitHubOrganizationDirectory", () => {
  function page(ids: number[]) {
    return new Response(JSON.stringify(ids.map((id) => ({ id, login: `l${id}` }))), {
      status: 200,
    });
  }

  it("lists every page of members, including private ones", async () => {
    const first = Array.from({ length: 100 }, (_, i) => i + 1);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page(first))
      .mockResolvedValueOnce(page([101]));

    const ids = await new GitHubOrganizationDirectory(async () => "tok", fetcher).listMemberIds(
      "acme"
    );

    expect(ids.size).toBe(101);
    expect(ids.has("101")).toBe(true);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toContain("/orgs/acme/members?filter=all&per_page=100&page=1");
    expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("throws rather than returning a partial list when GitHub refuses", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 403 }));

    await expect(
      new GitHubOrganizationDirectory(async () => "tok", fetcher).listMemberIds("acme")
    ).rejects.toThrow(/403/);
  });
});
