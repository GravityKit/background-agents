import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { McpServerStore } from "../../src/db/mcp-servers";
import { sessionOwnerUserId } from "../../src/db/session-owner";
import { cleanD1Tables } from "./cleanup";
import { initNamedSession, serviceFetch } from "./helpers";

const OWNER_ID = "11111111111111111111111111111111"; // the default signed-in browser user (owner)
const MEMBER = { userId: "22222222222222222222222222222222", role: "member" as const };
const OTHER_MEMBER = { userId: "33333333333333333333333333333333", role: "member" as const };

type Who = "owner" | typeof MEMBER | typeof OTHER_MEMBER;

interface ServerBody {
  id: string;
  revision: number;
  name: string;
  visibility?: string;
  ownerUserId?: string | null;
  isMine?: boolean;
  credentialKeys?: string[];
}

async function call(who: Who, path: string, init?: { method?: string; body?: unknown }) {
  return serviceFetch(`https://test.local${path}`, {
    method: init?.method,
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    ...(who === "owner" ? {} : { as: who }),
  });
}

function automem(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    type: "local",
    command: ["npx", "-y", "@verygoodplugins/mcp-automem"],
    env: { AUTOMEM_ENDPOINT: "https://memory.example.com", AUTOMEM_API_KEY: "test-key" },
    ...extra,
  };
}

async function listNames(who: Who): Promise<string[]> {
  const response = await call(who, "/mcp-servers");
  expect(response.status).toBe(200);
  const body = await response.json<ServerBody[] | { servers: ServerBody[] }>();
  const servers = Array.isArray(body) ? body : body.servers;
  return servers.map((s) => s.name).sort();
}

function store() {
  return new McpServerStore(env.DB, env.REPO_SECRETS_ENCRYPTION_KEY!);
}

describe("personal MCP servers", () => {
  beforeEach(cleanD1Tables);

  it("lets a member create only personal servers, hidden from everyone else", async () => {
    const shared = await call(MEMBER, "/mcp-servers", {
      method: "POST",
      body: automem("member-shared", { visibility: "shared" }),
    });
    expect(shared.status).toBe(403);

    const created = await call(MEMBER, "/mcp-servers", {
      method: "POST",
      body: automem("member-automem"),
    });
    expect(created.status).toBe(201);
    const body = await created.json<ServerBody>();
    expect(body).toMatchObject({
      visibility: "personal",
      ownerUserId: MEMBER.userId,
      isMine: true,
    });

    const adminShared = await call("owner", "/mcp-servers", {
      method: "POST",
      body: automem("team-tools"),
    });
    expect(adminShared.status).toBe(201);
    expect(await adminShared.json<ServerBody>()).toMatchObject({ visibility: "shared" });

    expect(await listNames(MEMBER)).toEqual(["member-automem", "team-tools"]);
    expect(await listNames("owner")).toEqual(["team-tools"]);
    expect(await listNames(OTHER_MEMBER)).toEqual(["team-tools"]);
    expect((await call("owner", `/mcp-servers/${body.id}`)).status).toBe(404);
    expect((await call(OTHER_MEMBER, `/mcp-servers/${body.id}`)).status).toBe(404);
  });

  it("lets a member change and delete only their own servers", async () => {
    const shared = await (
      await call("owner", "/mcp-servers", { method: "POST", body: automem("team-tools") })
    ).json<ServerBody>();
    const mine = await (
      await call(MEMBER, "/mcp-servers", { method: "POST", body: automem("member-automem") })
    ).json<ServerBody>();

    const editShared = await call(MEMBER, `/mcp-servers/${shared.id}`, {
      method: "PUT",
      body: { enabled: false, revision: shared.revision },
    });
    expect(editShared.status).toBe(403);
    expect((await call(MEMBER, `/mcp-servers/${shared.id}`, { method: "DELETE" })).status).toBe(
      403
    );

    const shareMine = await call(MEMBER, `/mcp-servers/${mine.id}`, {
      method: "PUT",
      body: { visibility: "shared", revision: mine.revision },
    });
    expect(shareMine.status).toBe(403);

    const editMine = await call(MEMBER, `/mcp-servers/${mine.id}`, {
      method: "PUT",
      body: { enabled: false, revision: mine.revision },
    });
    expect(editMine.status).toBe(200);

    expect((await call(OTHER_MEMBER, `/mcp-servers/${mine.id}`, { method: "DELETE" })).status).toBe(
      404
    );
    expect((await call("owner", `/mcp-servers/${mine.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await call(MEMBER, `/mcp-servers/${mine.id}`, { method: "DELETE" })).status).toBe(200);
  });

  it("lets an admin make a server personal to themselves", async () => {
    const created = await call("owner", "/mcp-servers", {
      method: "POST",
      body: automem("zack-automem", { visibility: "personal" }),
    });
    expect(created.status).toBe(201);
    const server = await created.json<ServerBody>();
    expect(server).toMatchObject({ visibility: "personal", ownerUserId: OWNER_ID, isMine: true });
    expect(await listNames(MEMBER)).toEqual([]);

    const shared = await call("owner", `/mcp-servers/${server.id}`, {
      method: "PUT",
      body: { visibility: "shared", revision: server.revision },
    });
    expect(shared.status).toBe(200);
    expect(await shared.json<ServerBody>()).toMatchObject({
      visibility: "shared",
      ownerUserId: null,
    });
    expect(await listNames(MEMBER)).toEqual(["zack-automem"]);
  });

  it("loads a personal server only into sessions its owner owns", async () => {
    await call("owner", "/mcp-servers", { method: "POST", body: automem("team-tools") });
    await call(MEMBER, "/mcp-servers", { method: "POST", body: automem("member-automem") });

    const now = Date.now();
    const memberSession = `mcp-member-${now}`;
    const otherSession = `mcp-other-${now}`;
    await initNamedSession(memberSession, { userId: MEMBER.userId });
    await initNamedSession(otherSession, { userId: OTHER_MEMBER.userId });

    const forSession = async (sessionId: string) =>
      (await store().getForLaunch([], await sessionOwnerUserId(env.DB, sessionId)))
        .map((s) => s.name)
        .sort();

    expect(await forSession(memberSession)).toEqual(["member-automem", "team-tools"]);
    expect(await forSession(otherSession)).toEqual(["team-tools"]);
    // An unknown or ownerless session gets shared servers only.
    expect(await forSession("no-such-session")).toEqual(["team-tools"]);

    const [personal] = (await store().getForLaunch([], MEMBER.userId)).filter(
      (s) => s.name === "member-automem"
    );
    expect(personal.type === "local" ? personal.env : undefined).toEqual({
      AUTOMEM_ENDPOINT: "https://memory.example.com",
      AUTOMEM_API_KEY: "test-key",
    });
  });
});
