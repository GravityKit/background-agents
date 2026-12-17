import { beforeEach, describe, expect, it } from "vitest";
import { SELF, env } from "cloudflare:test";
import { buildServiceAuthHeaders } from "@open-inspect/shared/service-auth";
import {
  MEDIA_ACCESS_MODES,
  type MediaAccessMode,
} from "@open-inspect/shared/types/security-settings";
import { SecuritySettingsStore } from "../../src/db/security-settings";
import { cleanD1Tables } from "./cleanup";
import {
  initNamedSession,
  queryDO,
  seedMessage,
  seedSandboxAuthHash,
  serviceFetch,
} from "./helpers";

const SETTINGS_URL = "https://test.local/security-settings";
const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function putSettings(mediaAccess: MediaAccessMode): Promise<Response> {
  return serviceFetch(SETTINGS_URL, {
    method: "PUT",
    body: JSON.stringify({ mediaAccess }),
  });
}

describe("security settings API", () => {
  beforeEach(cleanD1Tables);

  it("defaults to private and round-trips each mode", async () => {
    const initial = await serviceFetch(SETTINGS_URL);
    expect(initial.status).toBe(200);
    expect(initial.headers.get("Cache-Control")).toBe("no-store");
    await expect(initial.json()).resolves.toEqual({ mediaAccess: "private" });

    for (const mediaAccess of MEDIA_ACCESS_MODES) {
      const saved = await putSettings(mediaAccess);
      expect(saved.status).toBe(200);
      await expect(saved.json()).resolves.toEqual({ mediaAccess });
      await expect(serviceFetch(SETTINGS_URL).then((r) => r.json())).resolves.toEqual({
        mediaAccess,
      });
    }
  });

  it("rejects malformed settings", async () => {
    for (const body of [{}, { mediaAccess: "everyone" }, { mediaAccess: true }, { other: 1 }]) {
      const response = await serviceFetch(SETTINGS_URL, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
  });

  it.each(["member", "viewer"] as const)("forbids the %s role", async (initialUserRole) => {
    expect((await serviceFetch(SETTINGS_URL, { initialUserRole })).status).toBe(403);
    const put = await serviceFetch(SETTINGS_URL, {
      method: "PUT",
      initialUserRole,
      body: JSON.stringify({ mediaAccess: "public" }),
    });
    expect(put.status).toBe(403);
    await expect(new SecuritySettingsStore(env.DB).get()).resolves.toEqual({
      mediaAccess: "private",
    });
  });
});

describe("public media route", () => {
  beforeEach(cleanD1Tables);

  async function uploadScreenshot(): Promise<{ sessionName: string; artifactId: string }> {
    const sessionName = `image-proxy-media-${Date.now()}`;
    const token = `sandbox-token-${sessionName}`;
    const { stub } = await initNamedSession(sessionName);
    await seedSandboxAuthHash(stub, { authToken: token, sandboxId: "sandbox-1" });
    const participants = await queryDO<{ id: string }>(
      stub,
      "SELECT id FROM participants WHERE user_id = ?",
      "user-1"
    );
    await seedMessage(stub, {
      id: "msg-1",
      authorId: participants[0].id,
      content: "Capture a screenshot",
      source: "sandbox",
      status: "processing",
      createdAt: Date.now() - 1_000,
      startedAt: Date.now() - 500,
    });

    const form = new FormData();
    form.append("file", new File([PNG_SIGNATURE], "shot.png", { type: "image/png" }));
    form.append("artifactType", "screenshot");
    const upload = await SELF.fetch(`https://test.local/sessions/${sessionName}/media`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    expect(upload.status).toBe(201);
    const { artifactId } = await upload.json<{ artifactId: string }>();
    return { sessionName, artifactId };
  }

  // The caller contract: the web service's signature alone, with no browser session cookie.
  async function fetchAsWebServiceWithoutSession(url: string): Promise<Response> {
    return SELF.fetch(url, {
      headers: await buildServiceAuthHeaders({
        service: "web",
        secret: "test-service-secret-web",
        method: "GET",
        url,
      }),
    });
  }

  const publicMediaUrl = (audience: string, sessionName: string, artifactId: string) =>
    `https://test.local/internal/public-media/${audience}/sessions/${sessionName}/media/${artifactId}`;

  const SERVED: Record<MediaAccessMode, Record<"github-image-proxy" | "anonymous", boolean>> = {
    private: { "github-image-proxy": false, anonymous: false },
    "github-image-proxy": { "github-image-proxy": true, anonymous: false },
    public: { "github-image-proxy": true, anonymous: true },
  };

  describe.each(MEDIA_ACCESS_MODES)("when media access is %s", (mode) => {
    it.each(["github-image-proxy", "anonymous"] as const)(
      "answers the %s audience as the setting dictates",
      async (audience) => {
        const { sessionName, artifactId } = await uploadScreenshot();
        if (mode !== "private") await putSettings(mode);

        const response = await fetchAsWebServiceWithoutSession(
          publicMediaUrl(audience, sessionName, artifactId)
        );

        if (SERVED[mode][audience]) {
          expect(response.status).toBe(200);
          expect(response.headers.get("Content-Type")).toBe("image/png");
          expect(response.headers.get("Cache-Control")).toBe("no-store");
          expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(
            Array.from(PNG_SIGNATURE)
          );
        } else {
          expect(response.status).toBe(404);
        }
      }
    );
  });

  it("refuses an unknown audience even when media is public", async () => {
    const { sessionName, artifactId } = await uploadScreenshot();
    await putSettings("public");

    const response = await fetchAsWebServiceWithoutSession(
      publicMediaUrl("someone-else", sessionName, artifactId)
    );

    expect(response.status).toBe(404);
  });

  it("still reports a missing artifact as not found when public", async () => {
    const { sessionName } = await uploadScreenshot();
    await putSettings("public");

    const response = await fetchAsWebServiceWithoutSession(
      publicMediaUrl("anonymous", sessionName, "missing-artifact")
    );

    expect(response.status).toBe(404);
  });

  it("is only available to the web service", async () => {
    const { sessionName, artifactId } = await uploadScreenshot();
    await putSettings("public");
    const url = publicMediaUrl("anonymous", sessionName, artifactId);

    const unsigned = await SELF.fetch(url);
    const otherService = await SELF.fetch(url, {
      headers: await buildServiceAuthHeaders({
        service: "slack-bot",
        secret: "test-service-secret-slack-bot",
        method: "GET",
        url,
      }),
    });

    expect(unsigned.status).toBe(401);
    expect(otherService.status).toBe(401);
  });
});
