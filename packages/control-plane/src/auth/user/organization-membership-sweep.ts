/**
 * Daily suspension of members who have left every admitting GitHub organization.
 *
 * Organization membership is checked only at sign-in, and a browser session
 * renews for as long as it is used, so removing someone from the organization
 * does not stop them. This sweep closes that gap: it lists each admitting
 * organization's members with that organization's own GitHub App installation
 * token and suspends anyone who signs in with GitHub, is in none of them, and
 * is not admitted by a user, email or domain rule. Suspension also ends their
 * browser sessions.
 *
 * It fails closed. Any organization it cannot list, or a result that would
 * suspend more members than `MAX_LEAVER_SHARE` allows, suspends nobody: a token
 * that lost the Members permission sees only public members, and that must
 * read as an outage rather than as most of the workspace having left. A member
 * it cannot prove is outside every other admission rule is left alone and
 * counted as unverified.
 */

import { z } from "zod";
import type { AdmissionRules } from "@open-inspect/shared/admission-settings";
import type { Logger } from "../../logger";
import type {
  LeaverSuspensionStatus,
  OrganizationSweepCandidate,
} from "../../db/organization-leaver-store";

/** Daily at 04:41 UTC; off every other job's minute so no two fire together. */
export const ORGANIZATION_MEMBERSHIP_SWEEP_CRON = "41 4 * * *";

/** Above this share of candidates leaving in one run, the sweep suspends nobody. */
export const MAX_LEAVER_SHARE = 0.2;

/** Leavers a run may suspend however large the workspace; a larger result waits for a person. */
export const MAX_LEAVERS_PER_RUN = 25;

const MEMBERS_PAGE_SIZE = 100;
/** 100 pages of 100 members; an organization larger than this is not listed in one run. */
const MAX_MEMBER_PAGES = 100;
const GITHUB_TIMEOUT_MS = 10_000;

const membersPageSchema = z.array(z.object({ id: z.number() }));
const accountSchema = z.object({ login: z.string() });

/** Reads organization membership and account logins from GitHub. */
export interface OrganizationDirectory {
  listMemberIds(organization: string): Promise<Set<string>>;
  /** The account's current login, read through `organization`'s credentials. */
  currentLogin(githubUserId: string, organization: string): Promise<string>;
}

export interface OrganizationLeaverPersistence {
  listCandidates(): Promise<OrganizationSweepCandidate[]>;
  suspendLeaver(input: {
    targetUserId: string;
    organizations: readonly string[];
    requestId: string;
    now: number;
  }): Promise<LeaverSuspensionStatus>;
}

export interface OrganizationSweepPolicy {
  rules: AdmissionRules;
  unsafeAllowAllUsers: boolean;
}

export type OrganizationSweepSkip =
  | "no_organizations"
  | "allow_all"
  | "directory_unavailable"
  | "policy_unavailable"
  | "organization_unavailable"
  | "too_many_leavers";

export interface OrganizationSweepResult {
  skipped: OrganizationSweepSkip | null;
  /** Users, not identities: a user may link more than one GitHub account. */
  candidates: number;
  leavers: number;
  suspended: number;
  /** Owners who left; never suspended automatically. */
  ownersLeft: number;
  /** Leavers another admission rule might still admit; left for a person. */
  unverified: number;
  errored: number;
}

/** A workspace member and every GitHub identity linked to them. */
interface SweepUser {
  userId: string;
  githubUserIds: string[];
  storedLogins: string[];
  verifiedEmail: string | null;
  isOwner: boolean;
}

/** Calls GitHub with a per-organization installation token. */
export class GitHubOrganizationDirectory implements OrganizationDirectory {
  constructor(
    private readonly tokenFor: (organization: string) => Promise<string>,
    private readonly fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly userAgent = "Open-Inspect-Control-Plane"
  ) {}

  private async get(url: string, token: string): Promise<Response> {
    return this.fetcher(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": this.userAgent,
      },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  }

  async listMemberIds(organization: string): Promise<Set<string>> {
    const token = await this.tokenFor(organization);
    const ids = new Set<string>();
    for (let page = 1; page <= MAX_MEMBER_PAGES; page++) {
      const response = await this.get(
        `https://api.github.com/orgs/${encodeURIComponent(organization)}/members` +
          `?filter=all&per_page=${MEMBERS_PAGE_SIZE}&page=${page}`,
        token
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Listing ${organization} members failed with status ${response.status}`);
      }
      const members = membersPageSchema.parse(await response.json());
      for (const member of members) ids.add(String(member.id));
      if (members.length < MEMBERS_PAGE_SIZE) return ids;
    }
    throw new Error(`${organization} has more members than one sweep lists`);
  }

  async currentLogin(githubUserId: string, organization: string): Promise<string> {
    const token = await this.tokenFor(organization);
    const response = await this.get(
      `https://api.github.com/user/${encodeURIComponent(githubUserId)}`,
      token
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `Reading GitHub account ${githubUserId} failed with status ${response.status}`
      );
    }
    return accountSchema.parse(await response.json()).login;
  }
}

function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  return at > 0 && at < email.length - 1 ? email.slice(at + 1).toLowerCase() : null;
}

/** Whether the user's stored verified email is admitted by an email or domain rule. */
export function admittedByEmail(
  user: Pick<SweepUser, "verifiedEmail">,
  rules: AdmissionRules
): boolean {
  const email = user.verifiedEmail?.toLowerCase();
  if (!email) return false;
  if (rules.allowedEmails.includes(email)) return true;
  const domain = emailDomain(email);
  return domain !== null && rules.allowedEmailDomains.includes(domain);
}

function storedLoginAllowed(user: SweepUser, rules: AdmissionRules): boolean {
  return user.storedLogins.some((login) => rules.allowedGitHubUsers.includes(login.toLowerCase()));
}

/** Folds identity rows into one entry per user. */
function groupByUser(rows: readonly OrganizationSweepCandidate[]): SweepUser[] {
  const users = new Map<string, SweepUser>();
  for (const row of rows) {
    const user = users.get(row.userId) ?? {
      userId: row.userId,
      githubUserIds: [],
      storedLogins: [],
      verifiedEmail: row.verifiedEmail,
      isOwner: row.isOwner,
    };
    user.githubUserIds.push(row.githubUserId);
    if (row.githubLogin) user.storedLogins.push(row.githubLogin);
    users.set(row.userId, user);
  }
  return [...users.values()];
}

export class OrganizationMembershipSweep {
  constructor(
    private readonly policy: () => Promise<OrganizationSweepPolicy>,
    private readonly directory: OrganizationDirectory | null,
    private readonly store: OrganizationLeaverPersistence,
    private readonly log: Logger
  ) {}

  async run(now: number, requestId: string): Promise<OrganizationSweepResult> {
    const result: OrganizationSweepResult = {
      skipped: null,
      candidates: 0,
      leavers: 0,
      suspended: 0,
      ownersLeft: 0,
      unverified: 0,
      errored: 0,
    };
    const skip = (reason: OrganizationSweepSkip): OrganizationSweepResult => {
      result.skipped = reason;
      this.report(result);
      return result;
    };

    let policy: OrganizationSweepPolicy;
    try {
      policy = await this.policy();
    } catch {
      return skip("policy_unavailable");
    }
    const { rules } = policy;
    const organizations = rules.allowedGitHubOrganizations;
    if (organizations.length === 0) return skip("no_organizations");
    if (policy.unsafeAllowAllUsers) return skip("allow_all");
    const directory = this.directory;
    if (!directory) return skip("directory_unavailable");

    const members = new Set<string>();
    for (const organization of organizations) {
      try {
        for (const id of await directory.listMemberIds(organization)) members.add(id);
      } catch (error) {
        this.log.error("Organization membership sweep could not list an organization", {
          event: "auth.organization_sweep_list_failed",
          organization,
          error: error instanceof Error ? error.message : String(error),
        });
        return skip("organization_unavailable");
      }
    }

    const everyone = groupByUser(await this.store.listCandidates()).filter(
      (user) => !admittedByEmail(user, rules)
    );
    const outside = everyone.filter((user) => !user.githubUserIds.some((id) => members.has(id)));
    // A stored login can be stale, so a stored username match is confirmed live.
    // The rule list is short, so these lookups stay bounded.
    const admittedByLogin = new Set<SweepUser>();
    for (const user of outside.filter((u) => storedLoginAllowed(u, rules))) {
      const allowed = await this.liveLoginAllowed(user, rules, directory, organizations[0]!);
      if (allowed === false) continue;
      admittedByLogin.add(user);
      if (allowed === null) {
        result.unverified += 1;
        this.log.warn("A leaver's login could not be read; not suspended", {
          event: "auth.organization_sweep_unverified",
          user_id: user.userId,
        });
      }
    }
    const candidates = everyone.filter((user) => !admittedByLogin.has(user));
    result.candidates = candidates.length;
    const leavers = outside.filter((user) => !admittedByLogin.has(user));
    result.leavers = leavers.length;

    for (const owner of leavers.filter((user) => user.isOwner)) {
      result.ownersLeft += 1;
      this.log.warn("An owner is no longer in any admitting organization", {
        event: "auth.organization_sweep_owner_left",
        user_id: owner.userId,
      });
    }
    if (
      leavers.length > MAX_LEAVERS_PER_RUN ||
      leavers.length > Math.max(1, Math.floor(candidates.length * MAX_LEAVER_SHARE))
    ) {
      return skip("too_many_leavers");
    }

    for (const leaver of leavers.filter((user) => !user.isOwner)) {
      if (!(await this.provablyNotAdmitted(leaver, rules, directory, organizations[0]!))) {
        result.unverified += 1;
        this.log.warn("A leaver might still be admitted by another rule; not suspended", {
          event: "auth.organization_sweep_unverified",
          user_id: leaver.userId,
        });
        continue;
      }
      try {
        const status = await this.store.suspendLeaver({
          targetUserId: leaver.userId,
          organizations,
          requestId,
          now,
        });
        if (status === "applied") result.suspended += 1;
        else if (status === "owner_conflict") result.ownersLeft += 1;
      } catch (error) {
        result.errored += 1;
        this.log.warn("Organization membership sweep could not suspend a member", {
          event: "auth.organization_sweep_suspend_failed",
          user_id: leaver.userId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.report(result);
    return result;
  }

  /**
   * Sign-in admits by any verified GitHub email and by the account's live login.
   * Only the primary email is stored, so with any email or domain rule a leaver
   * cannot be proven unadmitted; logins are read live from GitHub, because a
   * stored login can be missing or out of date.
   */
  private async provablyNotAdmitted(
    leaver: SweepUser,
    rules: AdmissionRules,
    directory: OrganizationDirectory,
    organization: string
  ): Promise<boolean> {
    if (rules.allowedEmails.length > 0 || rules.allowedEmailDomains.length > 0) return false;
    if (rules.allowedGitHubUsers.length === 0) return true;
    return (await this.liveLoginAllowed(leaver, rules, directory, organization)) === false;
  }

  /** True or false from GitHub's live logins; null when a lookup fails. */
  private async liveLoginAllowed(
    user: SweepUser,
    rules: AdmissionRules,
    directory: OrganizationDirectory,
    organization: string
  ): Promise<boolean | null> {
    try {
      for (const id of user.githubUserIds) {
        const login = (await directory.currentLogin(id, organization)).toLowerCase();
        if (rules.allowedGitHubUsers.includes(login)) return true;
      }
      return false;
    } catch {
      return null;
    }
  }

  private report(result: OrganizationSweepResult): void {
    this.log.info("Organization membership sweep finished", {
      event: "auth.organization_sweep_finished",
      skipped: result.skipped,
      candidates: result.candidates,
      leavers: result.leavers,
      suspended: result.suspended,
      owners_left: result.ownersLeft,
      unverified: result.unverified,
      errored: result.errored,
    });
  }
}
