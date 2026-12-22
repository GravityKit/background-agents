import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { ProviderCredentialStore } from "../../src/db/provider-account-credentials";
import { ProviderDefaultStore } from "../../src/db/provider-account-defaults";
import { resolveSessionProviderAuth } from "../../src/session/provider-account-resolution";
import { parseAndValidateProviderSelections } from "../../src/model-provider-accounts/provider-selections";
import { cleanD1TablesWithoutProviders } from "./cleanup";
import { initNamedSession, routeRequest, seedSandboxAuth, serviceFetch } from "./helpers";

const OWNER_ID = "11111111111111111111111111111111"; // the default signed-in browser user (owner)
const MEMBER = { userId: "22222222222222222222222222222222", role: "member" as const };
const OTHER_MEMBER = { userId: "33333333333333333333333333333333", role: "member" as const };

type Who = "owner" | typeof MEMBER | typeof OTHER_MEMBER;

async function call(who: Who, path: string, init?: { method?: string; body?: unknown }) {
  return serviceFetch(`https://test.local${path}`, {
    method: init?.method,
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    ...(who === "owner" ? {} : { as: who }),
  });
}

/** A pasted Claude setup token: identity-less, so each connect makes a new account. */
async function connectClaude(
  who: Who,
  name: string,
  extra: Record<string, unknown> = {}
): Promise<Response> {
  return call(who, "/model-provider-accounts", {
    method: "POST",
    body: {
      provider: "anthropic",
      displayName: `Claude ${name}`,
      setupToken: `sk-ant-oat01-${name}`,
      ...extra,
    },
  });
}

/** The integration OpenAI stub always reports the same identity, acct-integration. */
async function connectOpenAI(who: Who): Promise<Response> {
  return call(who, "/model-provider-accounts", {
    method: "POST",
    body: {
      provider: "openai",
      displayName: "ChatGPT",
      refreshToken: "integration-openai-refresh",
      accountId: "acct-integration",
    },
  });
}

interface AccountBody {
  account: { id: string; visibility: string; ownerUserId: string | null; isMine: boolean };
}

async function ensureUser(id: string) {
  await env.DB.prepare(
    `INSERT INTO users (id, created_at, updated_at) VALUES (?, 1, 1) ON CONFLICT(id) DO NOTHING`
  )
    .bind(id)
    .run();
}

describe("personal provider accounts: management routes", () => {
  beforeEach(cleanD1TablesWithoutProviders);
  afterEach(cleanD1TablesWithoutProviders);

  it("lets a member connect a personal account and refuses a shared one", async () => {
    const shared = await connectClaude(MEMBER, "member-shared", { visibility: "shared" });
    expect(shared.status).toBe(403);

    const created = await connectClaude(MEMBER, "member");
    expect(created.status).toBe(201);
    const body = await created.json<AccountBody>();
    expect(body.account).toMatchObject({
      visibility: "personal",
      ownerUserId: MEMBER.userId,
      isMine: true,
    });

    // A personal account never becomes the provider default, even as the first account.
    const defaults = await call("owner", "/model-provider-account-defaults");
    await expect(defaults.json()).resolves.toEqual({ defaults: [] });
  });

  it("hides another user's personal account from everyone, admins included", async () => {
    const memberAccount = await (await connectClaude(MEMBER, "member")).json<AccountBody>();
    const ownerShared = await (await connectClaude("owner", "owner")).json<AccountBody>();
    expect(ownerShared.account.visibility).toBe("shared");

    const ownerList = await (
      await call("owner", "/model-provider-accounts")
    ).json<{ accounts: Array<{ id: string }> }>();
    expect(ownerList.accounts.map((account) => account.id)).toEqual([ownerShared.account.id]);

    const memberList = await (
      await call(MEMBER, "/model-provider-accounts")
    ).json<{ accounts: Array<{ id: string; isMine: boolean }> }>();
    expect(memberList.accounts.map((account) => account.id).sort()).toEqual(
      [memberAccount.account.id, ownerShared.account.id].sort()
    );

    const otherList = await (
      await call(OTHER_MEMBER, "/model-provider-accounts")
    ).json<{ accounts: Array<{ id: string }> }>();
    expect(otherList.accounts.map((account) => account.id)).toEqual([ownerShared.account.id]);

    const id = memberAccount.account.id;
    expect((await call("owner", `/model-provider-accounts/${id}`)).status).toBe(404);
    expect(
      (
        await call("owner", `/model-provider-accounts/${id}`, {
          method: "PATCH",
          body: { displayName: "Taken" },
        })
      ).status
    ).toBe(404);
    expect(
      (await call("owner", `/model-provider-accounts/${id}/disable`, { method: "POST" })).status
    ).toBe(404);
    expect(
      (await call("owner", `/model-provider-accounts/${id}`, { method: "DELETE" })).status
    ).toBe(404);
    expect((await call(OTHER_MEMBER, `/model-provider-accounts/${id}`)).status).toBe(404);
  });

  it("lets a member manage only their own personal accounts", async () => {
    const mine = await (await connectClaude(MEMBER, "member")).json<AccountBody>();
    const shared = await (await connectClaude("owner", "owner")).json<AccountBody>();

    const rename = await call(MEMBER, `/model-provider-accounts/${mine.account.id}`, {
      method: "PATCH",
      body: { displayName: "My ChatGPT" },
    });
    expect(rename.status).toBe(200);
    expect(
      (
        await call(MEMBER, `/model-provider-accounts/${mine.account.id}/disable`, {
          method: "POST",
        })
      ).status
    ).toBe(200);

    expect(
      (
        await call(MEMBER, `/model-provider-accounts/${shared.account.id}`, {
          method: "PATCH",
          body: { displayName: "Hijacked" },
        })
      ).status
    ).toBe(403);
    expect(
      (await call(MEMBER, `/model-provider-accounts/${shared.account.id}`, { method: "DELETE" }))
        .status
    ).toBe(403);
    // Visibility is an admin decision, even on the member's own account.
    expect(
      (
        await call(MEMBER, `/model-provider-accounts/${mine.account.id}`, {
          method: "PATCH",
          body: { visibility: "shared" },
        })
      ).status
    ).toBe(403);
  });

  it("refuses to take over another user's personal identity by connecting it again", async () => {
    expect((await connectOpenAI(MEMBER)).status).toBe(201);
    const second = await connectOpenAI(OTHER_MEMBER);
    expect(second.status).toBe(409);
    // An admin creating a shared account cannot adopt the member's personal one either.
    expect((await connectOpenAI("owner")).status).toBe(409);
  });

  it("lets an admin switch visibility, keeping the default shared", async () => {
    const first = await (await connectClaude("owner", "one")).json<AccountBody>();
    const second = await (await connectClaude("owner", "two")).json<AccountBody>();

    // The first shared account became the default: it cannot be made personal.
    const refused = await call("owner", `/model-provider-accounts/${first.account.id}`, {
      method: "PATCH",
      body: { visibility: "personal" },
    });
    expect(refused.status).toBe(409);

    const personal = await call("owner", `/model-provider-accounts/${second.account.id}`, {
      method: "PATCH",
      body: { visibility: "personal" },
    });
    expect(personal.status).toBe(200);
    await expect(personal.json()).resolves.toMatchObject({
      account: { visibility: "personal", ownerUserId: OWNER_ID, isMine: true },
    });
    // The member no longer sees it.
    const memberList = await (
      await call(MEMBER, "/model-provider-accounts")
    ).json<{ accounts: Array<{ id: string }> }>();
    expect(memberList.accounts.map((account) => account.id)).toEqual([first.account.id]);

    // A personal account cannot become the default.
    const defaultRefused = await call("owner", "/model-provider-account-defaults/anthropic", {
      method: "PUT",
      body: { providerAccountId: second.account.id },
    });
    expect(defaultRefused.status).toBe(409);

    const sharedAgain = await call("owner", `/model-provider-accounts/${second.account.id}`, {
      method: "PATCH",
      body: { visibility: "shared" },
    });
    expect(sharedAgain.status).toBe(200);
    await expect(sharedAgain.json()).resolves.toMatchObject({
      account: { visibility: "shared", ownerUserId: null, isMine: false },
    });
  });
});

const PERSONAL_ID = "c".repeat(32);
const SHARED_ID = "d".repeat(32);
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

async function seedAnthropicAccount(id: string, ownerUserId: string | null, now: number) {
  await new ModelProviderAccountStore(env.DB).create({
    id,
    provider: "anthropic",
    displayName: ownerUserId ? "Personal Claude" : "Shared Claude",
    visibility: ownerUserId ? "personal" : "shared",
    ownerUserId,
    now,
  });
  await new ProviderCredentialStore(env.DB, env.PROVIDER_ACCOUNTS_ENCRYPTION_KEY!).create({
    providerAccountId: id,
    provider: "anthropic",
    credentialSchemaVersion: 1,
    payload: {
      kind: "setup_token",
      token: `sk-ant-oat01-${id}`,
      expiresAt: now + YEAR_MS,
      scopes: ["user:inference"],
    },
    accessTokenExpiresAt: now + YEAR_MS,
    now,
  });
}

describe("personal provider accounts: use checks", () => {
  beforeEach(async () => {
    await cleanD1TablesWithoutProviders();
    await env.DB.exec(
      "DELETE FROM model_provider_account_defaults; DELETE FROM model_provider_account_credentials; DELETE FROM model_provider_accounts;"
    );
    await ensureUser("zack");
    await ensureUser("bob");
  });

  it("resolves a personal account only for its owner, and never as a default", async () => {
    const now = Date.now();
    await seedAnthropicAccount(PERSONAL_ID, "zack", now);
    const explicit = { anthropic: { mode: "provider_account" as const, accountId: PERSONAL_ID } };

    await expect(
      resolveSessionProviderAuth(env.DB, {
        explicit,
        unattended: false,
        harness: "claude",
        actorUserId: "zack",
      })
    ).resolves.toContainEqual(
      expect.objectContaining({ provider: "anthropic", providerAccountId: PERSONAL_ID })
    );
    for (const actorUserId of ["bob", null, undefined]) {
      await expect(
        resolveSessionProviderAuth(env.DB, {
          explicit,
          unattended: false,
          harness: "claude",
          actorUserId,
        })
      ).rejects.toMatchObject({ status: 404 });
    }

    await expect(
      new ProviderDefaultStore(env.DB).set("anthropic", PERSONAL_ID, null)
    ).rejects.toThrow(/shared/);
  });

  it("accepts a personal pin only for the automation owner and never for integrations", async () => {
    await seedAnthropicAccount(PERSONAL_ID, "zack", Date.now());
    const pins = { anthropic: { mode: "provider_account", accountId: PERSONAL_ID } };
    await expect(parseAndValidateProviderSelections(env.DB, pins, "zack")).resolves.toEqual(pins);
    await expect(parseAndValidateProviderSelections(env.DB, pins, "bob")).rejects.toMatchObject({
      status: 404,
    });
    // Integration settings pass no actor.
    await expect(parseAndValidateProviderSelections(env.DB, pins)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("refuses session creation on another user's personal account", async () => {
    await seedAnthropicAccount(PERSONAL_ID, "zack", Date.now());
    // The default browser user (the owner) is not zack.
    const response = await serviceFetch("https://test.local/sessions", {
      method: "POST",
      body: JSON.stringify({
        repoOwner: null,
        repoName: null,
        model: "anthropic/claude-sonnet-4-6",
        harness: "claude",
        providerSelections: {
          anthropic: { mode: "provider_account", accountId: PERSONAL_ID },
        },
      }),
    });
    expect(response.status).toBe(404);
  });

  it("issues a personal account's runtime credential only to its owner's sessions", async () => {
    const now = Date.now();
    await seedAnthropicAccount(PERSONAL_ID, "zack", now);
    await seedAnthropicAccount(SHARED_ID, null, now);
    const binding = (accountId: string) => [
      {
        provider: "anthropic" as const,
        authMode: "provider_account" as const,
        providerAccountId: accountId,
        selectionSource: "explicit",
      },
    ];
    const fetchCredential = async (sessionName: string) =>
      routeRequest(
        new Request(
          `http://localhost/sessions/${sessionName}/provider-auth/anthropic/runtime-credential`,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer sandbox-token",
              "X-Sandbox-ID": "sandbox-1",
              "Content-Type": "application/json",
            },
            body: "{}",
          }
        ),
        env,
        createExecutionContext()
      );

    const zackSession = `personal-owner-${now}`;
    const { stub: zackStub } = await initNamedSession(zackSession, {
      userId: "zack",
      providerAuth: binding(PERSONAL_ID),
    });
    await seedSandboxAuth(zackStub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
    expect((await fetchCredential(zackSession)).status).toBe(200);

    // A binding copied into bob's session (or made before the account went personal) is refused.
    const bobSession = `personal-other-${now}`;
    const { stub: bobStub } = await initNamedSession(bobSession, {
      userId: "bob",
      providerAuth: binding(PERSONAL_ID),
    });
    await seedSandboxAuth(bobStub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
    expect((await fetchCredential(bobSession)).status).toBe(404);

    const sharedSession = `shared-${now}`;
    const { stub: sharedStub } = await initNamedSession(sharedSession, {
      userId: "bob",
      providerAuth: binding(SHARED_ID),
    });
    await seedSandboxAuth(sharedStub, { authToken: "sandbox-token", sandboxId: "sandbox-1" });
    expect((await fetchCredential(sharedSession)).status).toBe(200);
  });
});
