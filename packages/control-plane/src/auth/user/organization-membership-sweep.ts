/**
 * Daily suspension of members who have left every admitting GitHub organization.
 *
 * Organization membership is checked only at sign-in, and a browser session
 * renews for as long as it is used, so removing someone from the organization
 * does not stop them. This sweep closes that gap: it lists each admitting
 * organization's members with the GitHub App's installation token and suspends
 * anyone who signs in with GitHub, is in none of them, and is not admitted by a
 * user, email or domain rule. Suspension also ends their browser sessions.
 *
 * It fails closed. Any organization it cannot list, or a result that would
 * suspend more members than `MAX_LEAVER_SHARE` allows, suspends nobody: a token
 * that lost the Members permission sees only public members, and that must
 * read as an outage rather than as most of the workspace having left.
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
const MEMBER_LIST_TIMEOUT_MS = 10_000;

const membersPageSchema = z.array(z.object({ id: z.number() }));

/** Lists an organization's members by GitHub account id. */
export interface OrganizationDirectory {
  listMemberIds(organization: string): Promise<Set<string>>;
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
  candidates: number;
  leavers: number;
  suspended: number;
  /** Owners who left; never suspended automatically. */
  ownersLeft: number;
  errored: number;
}

/** Calls GitHub's organization member list with an installation token. */
export class GitHubOrganizationDirectory implements OrganizationDirectory {
  constructor(
    private readonly token: () => Promise<string>,
    private readonly fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly userAgent = "Open-Inspect-Control-Plane"
  ) {}

  async listMemberIds(organization: string): Promise<Set<string>> {
    const token = await this.token();
    const ids = new Set<string>();
    for (let page = 1; page <= MAX_MEMBER_PAGES; page++) {
      const url =
        `https://api.github.com/orgs/${encodeURIComponent(organization)}/members` +
        `?filter=all&per_page=${MEMBERS_PAGE_SIZE}&page=${page}`;
      const response = await this.fetcher(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": this.userAgent,
        },
        signal: AbortSignal.timeout(MEMBER_LIST_TIMEOUT_MS),
      });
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
}

function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  return at > 0 && at < email.length - 1 ? email.slice(at + 1).toLowerCase() : null;
}

/** Whether a rule other than organization membership admits this member. */
export function admittedWithoutOrganization(
  candidate: OrganizationSweepCandidate,
  rules: AdmissionRules
): boolean {
  const login = candidate.githubLogin?.toLowerCase();
  if (login && rules.allowedGitHubUsers.includes(login)) return true;
  const email = candidate.verifiedEmail?.toLowerCase();
  if (!email) return false;
  if (rules.allowedEmails.includes(email)) return true;
  const domain = emailDomain(email);
  return domain !== null && rules.allowedEmailDomains.includes(domain);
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
    const organizations = policy.rules.allowedGitHubOrganizations;
    if (organizations.length === 0) return skip("no_organizations");
    if (policy.unsafeAllowAllUsers) return skip("allow_all");
    if (!this.directory) return skip("directory_unavailable");

    const members = new Set<string>();
    for (const organization of organizations) {
      try {
        for (const id of await this.directory.listMemberIds(organization)) members.add(id);
      } catch (error) {
        this.log.error("Organization membership sweep could not list an organization", {
          event: "auth.organization_sweep_list_failed",
          organization,
          error: error instanceof Error ? error.message : String(error),
        });
        return skip("organization_unavailable");
      }
    }

    const candidates = (await this.store.listCandidates()).filter(
      (candidate) => !admittedWithoutOrganization(candidate, policy.rules)
    );
    result.candidates = candidates.length;
    const leavers = candidates.filter((candidate) => !members.has(candidate.githubUserId));
    result.leavers = leavers.length;
    if (
      leavers.length > MAX_LEAVERS_PER_RUN ||
      leavers.length > Math.max(1, Math.floor(candidates.length * MAX_LEAVER_SHARE))
    ) {
      return skip("too_many_leavers");
    }

    for (const leaver of leavers) {
      if (leaver.isOwner) {
        result.ownersLeft += 1;
        this.log.warn("An owner is no longer in any admitting organization", {
          event: "auth.organization_sweep_owner_left",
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

  private report(result: OrganizationSweepResult): void {
    this.log.info("Organization membership sweep finished", {
      event: "auth.organization_sweep_finished",
      skipped: result.skipped,
      candidates: result.candidates,
      leavers: result.leavers,
      suspended: result.suspended,
      owners_left: result.ownersLeft,
      errored: result.errored,
    });
  }
}
