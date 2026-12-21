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

function directory(
  members: Record<string, number[]>,
  logins: Record<string, string> = {}
): OrganizationDirectory {
  return {
    async listMemberIds(organization) {
      const ids = members[organization];
      if (!ids) throw new Error("not found");
      return new Set(ids.map(String));
    },
    async currentLogin(githubUserId) {
      const login = logins[githubUserId];
      if (!login) throw new Error("lookup failed");
      return login;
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
      directory({ acme: [1, 2, 3, 4, 5, 6, 7] }, { "8": "Contractor" }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ candidates: 7, leavers: 0, unverified: 0 });
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("treats a user's linked GitHub accounts as one member", async () => {
    const { all, stay } = workspace();
    const persistence = store([...all, member(99, { userId: "user-3" })]);

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ candidates: 10, leavers: 0 });
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("checks a username rule against the account's live login, not the stored one", async () => {
    const all = workspace().all.map((m, i) => (i === 2 ? { ...m, githubLogin: null } : m));
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["contractor"] }),
      directory({ acme: [1, 2, 4, 5, 6, 7, 8, 9, 10] }, { "3": "Contractor" }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ candidates: 9, leavers: 0, suspended: 0, unverified: 0 });
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("suspends a leaver whose stored login is allowed but who has since renamed", async () => {
    const all = workspace().all.map((m, i) => (i === 2 ? { ...m, githubLogin: "Contractor" } : m));
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["contractor"] }),
      directory({ acme: [1, 2, 4, 5, 6, 7, 8, 9, 10] }, { "3": "someone-new" }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ candidates: 10, leavers: 1, suspended: 1 });
    expect(persistence.suspendLeaver).toHaveBeenCalledWith(
      expect.objectContaining({ targetUserId: "user-3" })
    );
  });

  it("reports a stored-login match it cannot confirm live as unverified", async () => {
    const all = workspace().all.map((m, i) => (i === 2 ? { ...m, githubLogin: "Contractor" } : m));
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["contractor"] }),
      directory({ acme: [1, 2, 4, 5, 6, 7, 8, 9, 10] }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ leavers: 0, suspended: 0, unverified: 1 });
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("does not let username-admitted outsiders push a real leaver over the limit", async () => {
    const all = workspace().all.map((m, i) =>
      i === 2 || i === 3 ? { ...m, githubLogin: null } : m
    );
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["alice", "bob"] }),
      directory(
        { acme: [1, 2, 6, 7, 8, 9, 10] },
        { "3": "Alice", "4": "Bob", "5": "someone-else" }
      ),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: null, leavers: 1, suspended: 1 });
    expect(persistence.suspendLeaver).toHaveBeenCalledWith(
      expect.objectContaining({ targetUserId: "user-5" })
    );
  });

  it("leaves a leaver alone when their live login cannot be read", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["someone-else"] }),
      directory({ acme: stay }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ suspended: 0, unverified: 1 });
  });

  it("leaves a leaver alone when an email rule might admit an unstored address", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedEmailDomains: ["corp.example"] }),
      directory({ acme: stay }),
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ leavers: 1, suspended: 0, unverified: 1 });
    expect(persistence.suspendLeaver).not.toHaveBeenCalled();
  });

  it("reports email-rule holds even when there are too many leavers", async () => {
    const { all, stay } = workspace([3, 4, 5]);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedEmailDomains: ["corp.example"] }),
      directory({ acme: stay }),
      store(all),
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: null, leavers: 3, suspended: 0, unverified: 3 });
  });

  it("still reports owners who left when the leaver limit stops the run", async () => {
    const { stay } = workspace([1, 2, 3]);
    const all = workspace().all.map((m, i) => (i === 0 ? { ...m, isOwner: true } : m));

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      store(all),
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: "too_many_leavers", ownersLeft: 1 });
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

    const ids = await new GitHubOrganizationDirectory(
      async (org) => `tok-${org}`,
      fetcher
    ).listMemberIds("acme");

    expect(ids.size).toBe(101);
    expect(ids.has("101")).toBe(true);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toContain("/orgs/acme/members?filter=all&per_page=100&page=1");
    expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer tok-acme");
  });

  it("throws rather than returning a partial list when GitHub refuses", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 403 }));

    await expect(
      new GitHubOrganizationDirectory(async (org) => `tok-${org}`, fetcher).listMemberIds("acme")
    ).rejects.toThrow(/403/);
  });

  it("reads an account's current login by its id", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ login: "Renamed" }), { status: 200 }));

    const login = await new GitHubOrganizationDirectory(
      async (org) => `tok-${org}`,
      fetcher
    ).currentLogin("42", "acme");

    expect(login).toBe("Renamed");
    expect(String(fetcher.mock.calls[0]![0])).toBe("https://api.github.com/user/42");
  });
});
