import { describe, expect, it, vi } from "vitest";
import {
  ProviderAccountSelectionPolicy,
  ProviderAccountSelectionPolicyError,
} from "./selection-policy";

const KEY_ID = "4".repeat(32);

function policy(keys: string[]) {
  const apiKeys = {
    exists: vi.fn(async (_provider: string, id: string) => keys.includes(id)),
    hasAny: vi.fn(async () => keys.length > 0),
  };
  const accounts = { getById: vi.fn(async () => null) };
  return {
    apiKeys,
    accounts,
    policy: new ProviderAccountSelectionPolicy(accounts, { get: () => ({}) }, apiKeys),
  };
}

describe("ProviderAccountSelectionPolicy.validateConnection", () => {
  it("accepts an active key for a pin or a default", async () => {
    const { policy: subject } = policy([KEY_ID]);
    await expect(
      subject.validateConnection({ provider: "openai" }, KEY_ID, {
        source: "Selected",
        kind: "api_key",
      })
    ).resolves.toEqual({ kind: "api_key" });
    await expect(
      subject.validateConnection({ provider: "openai", harness: "codex" }, KEY_ID, {
        source: "Default",
      })
    ).resolves.toEqual({ kind: "api_key" });
  });

  it("refuses a deleted key by name, as a missing account is refused", async () => {
    const { policy: subject } = policy([]);
    const refusal = await subject
      .validateConnection({ provider: "openai" }, KEY_ID, { source: "Selected", kind: "api_key" })
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ProviderAccountSelectionPolicyError);
    expect(refusal).toMatchObject({
      message: "Selected openai API key was not found",
      status: 404,
    });
  });

  it("falls through to the account check when the id is not a key", async () => {
    const { policy: subject, accounts } = policy([]);
    await expect(
      subject.validateConnection({ provider: "openai" }, "5".repeat(32), { source: "Default" })
    ).rejects.toMatchObject({ status: 404 });
    expect(accounts.getById).toHaveBeenCalled();
  });

  it("rejects a malformed id before any lookup", async () => {
    const { policy: subject, apiKeys } = policy([KEY_ID]);
    await expect(
      subject.validateConnection({ provider: "openai" }, "nope", { source: "Selected" })
    ).rejects.toMatchObject({ status: 400 });
    expect(apiKeys.exists).not.toHaveBeenCalled();
  });
});

describe("ProviderAccountSelectionPolicy.validateKeylessApiKeyUse", () => {
  it("accepts a keyless API-key selection when the provider has any API key", async () => {
    const { policy: subject, apiKeys } = policy([KEY_ID]);
    await expect(
      subject.validateKeylessApiKeyUse({ provider: "anthropic" }, "Selected")
    ).resolves.toBeUndefined();
    expect(apiKeys.hasAny).toHaveBeenCalledWith("anthropic");
  });

  it("refuses it with a conflict when the provider has no API key", async () => {
    const { policy: subject } = policy([]);
    const refusal = await subject
      .validateKeylessApiKeyUse({ provider: "anthropic" }, "Selected")
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ProviderAccountSelectionPolicyError);
    expect(refusal).toMatchObject({ status: 409 });
  });
});

describe("ProviderAccountSelectionPolicy personal accounts", () => {
  const ACCOUNT_ID = "6".repeat(32);
  function personalPolicy(visibility: "shared" | "personal", ownerUserId: string | null) {
    const account = {
      id: ACCOUNT_ID,
      provider: "anthropic" as const,
      displayName: "Claude",
      externalAccountId: null,
      status: "active" as const,
      createdBy: null,
      updatedBy: null,
      lastVerifiedAt: null,
      lastUsedAt: null,
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null,
      visibility,
      ownerUserId,
    };
    return new ProviderAccountSelectionPolicy(
      { getById: vi.fn(async () => account) },
      { get: () => ({}) }
    );
  }

  it("lets only the owner select a personal account", async () => {
    const subject = personalPolicy("personal", "owner-1");
    await expect(
      subject.validateAccountUse(
        { provider: "anthropic", actorUserId: "owner-1" },
        ACCOUNT_ID,
        "Selected"
      )
    ).resolves.toMatchObject({ id: ACCOUNT_ID });
    for (const actorUserId of ["someone-else", null, undefined]) {
      await expect(
        subject.validateAccountUse({ provider: "anthropic", actorUserId }, ACCOUNT_ID, "Selected")
      ).rejects.toMatchObject({ status: 404 });
    }
    await expect(subject.validateSelection("anthropic", ACCOUNT_ID)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("never uses a personal account as a default, even for its owner", async () => {
    await expect(
      personalPolicy("personal", "owner-1").validateAccountUse(
        { provider: "anthropic", actorUserId: "owner-1" },
        ACCOUNT_ID,
        "Default"
      )
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      personalPolicy("shared", null).validateDefault("anthropic", ACCOUNT_ID)
    ).resolves.toMatchObject({ id: ACCOUNT_ID });
  });
});
