import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as PublicMediaModule from "@/lib/public-media";

vi.mock("@/lib/server-auth-session", () => ({
  getServerAuthSession: vi.fn(),
}));

vi.mock("@/lib/control-plane", () => ({
  controlPlaneUserFetch: vi.fn(),
}));

vi.mock("@/lib/public-media", async (importOriginal) => ({
  ...(await importOriginal<typeof PublicMediaModule>()),
  fetchPublicSessionMedia: vi.fn(),
}));

import { fetchPublicSessionMedia } from "@/lib/public-media";
import { getServerAuthSession } from "@/lib/server-auth-session";
import { controlPlaneUserFetch } from "@/lib/control-plane";
import { GET } from "./route";

describe("session media API route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Private by default: the control plane refuses any caller without a session.
    vi.mocked(fetchPublicSessionMedia).mockResolvedValue(
      Response.json({ error: "Media artifact not found" }, { status: 404 })
    );
  });

  it("preserves a control-plane 401 without a separate session lookup", async () => {
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(
      Response.json({ error: "Unauthorized" }, { status: 401 })
    );

    const response = await GET(new Request("http://localhost/api/sessions/session-1/media/a1"), {
      params: Promise.resolve({
        id: "session-1",
        artifactId: "artifact-1",
      }),
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Failed to fetch media" });
    expect(getServerAuthSession).not.toHaveBeenCalled();
  });

  it("rejects invalid artifact IDs before proxying to the control plane", async () => {
    const response = await GET(new Request("http://localhost/api/sessions/session-1/media/bad"), {
      params: Promise.resolve({
        id: "session-1",
        artifactId: "../../admin",
      }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid artifact ID" });
    expect(controlPlaneUserFetch).not.toHaveBeenCalled();
  });

  it("rejects invalid session IDs before proxying to the control plane", async () => {
    const response = await GET(new Request("http://localhost/api/sessions/bad/media/a1"), {
      params: Promise.resolve({
        id: "../admin",
        artifactId: "artifact-1",
      }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid session ID" });
    expect(controlPlaneUserFetch).not.toHaveBeenCalled();
  });

  it("proxies successful media streams with private no-store caching", async () => {
    const upstreamBody = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(
      new Response(upstreamBody, {
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(upstreamBody.byteLength),
          ETag: '"artifact-etag"',
        },
      })
    );

    const response = await GET(new Request("http://localhost/api/sessions/session-1/media/a1"), {
      params: Promise.resolve({
        id: "session-1",
        artifactId: "artifact-1",
      }),
    });

    expect(controlPlaneUserFetch).toHaveBeenCalledWith("/sessions/session-1/media/artifact-1");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Vary")).toBe("Cookie");
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Content-Length")).toBeNull();
    expect(response.headers.get("ETag")).toBe('"artifact-etag"');
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(
      Array.from(upstreamBody)
    );
  });

  it("does not reuse the encoded payload length for a decoded media stream", async () => {
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(
      new Response("decoded media", {
        headers: {
          "Content-Type": "text/plain",
          "Content-Encoding": "br",
          "Content-Length": "4",
        },
      })
    );

    const response = await GET(new Request("http://localhost/api/sessions/session-1/media/a1"), {
      params: Promise.resolve({
        id: "session-1",
        artifactId: "artifact-1",
      }),
    });

    expect(response.headers.get("Content-Encoding")).toBeNull();
    expect(response.headers.get("Content-Length")).toBeNull();
    await expect(response.text()).resolves.toBe("decoded media");
  });

  it("forwards range requests and range response headers", async () => {
    const upstreamBody = Uint8Array.from([0x66, 0x74, 0x79, 0x70]);
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(
      new Response(upstreamBody, {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(upstreamBody.byteLength),
          "Content-Range": "bytes 4-7/24",
          "Accept-Ranges": "bytes",
          ETag: '"video-etag"',
        },
      })
    );

    const response = await GET(
      new Request("http://localhost/api/sessions/session-1/media/a1", {
        headers: { Range: "bytes=4-7" },
      }),
      {
        params: Promise.resolve({
          id: "session-1",
          artifactId: "artifact-1",
        }),
      }
    );

    expect(controlPlaneUserFetch).toHaveBeenCalledWith("/sessions/session-1/media/artifact-1", {
      headers: { Range: "bytes=4-7" },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Type")).toBe("video/mp4");
    expect(response.headers.get("Content-Length")).toBeNull();
    expect(response.headers.get("Content-Range")).toBe("bytes 4-7/24");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("ETag")).toBe('"video-etag"');
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(
      Array.from(upstreamBody)
    );
  });

  it("passes through upstream error statuses", async () => {
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(
      new Response("not found", {
        status: 404,
      })
    );

    const response = await GET(new Request("http://localhost/api/sessions/session-1/media/a1"), {
      params: Promise.resolve({
        id: "session-1",
        artifactId: "artifact-1",
      }),
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Failed to fetch media" });
  });

  it("returns 500 when the control plane request throws", async () => {
    vi.mocked(controlPlaneUserFetch).mockRejectedValue(new Error("boom"));

    const response = await GET(new Request("http://localhost/api/sessions/session-1/media/a1"), {
      params: Promise.resolve({
        id: "session-1",
        artifactId: "artifact-1",
      }),
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Failed to fetch media" });
  });

  describe("without a session", () => {
    const camoHeaders = {
      "User-Agent": "github-camo (a43d42b9)",
      Via: "HTTP/1.1 github-camo (a43d42b9)",
    };
    const params = { params: Promise.resolve({ id: "session-1", artifactId: "artifact-1" }) };
    const mediaRequest = (headers: Record<string, string> = {}) =>
      new Request("http://localhost/api/sessions/session-1/media/a1", { headers });

    it("serves GitHub's image proxy through the public path, uncached", async () => {
      vi.mocked(fetchPublicSessionMedia).mockResolvedValue(
        new Response(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]), {
          headers: { "Content-Type": "image/png" },
        })
      );

      const response = await GET(mediaRequest(camoHeaders), params);

      expect(fetchPublicSessionMedia).toHaveBeenCalledWith("/sessions/session-1/media/artifact-1", {
        audience: "github-image-proxy",
        range: null,
      });
      expect(controlPlaneUserFetch).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Vary")).toBeNull();
      expect(response.headers.get("Content-Type")).toBe("image/png");
    });

    it("forwards range requests from the image proxy", async () => {
      vi.mocked(fetchPublicSessionMedia).mockResolvedValue(
        new Response("x", { status: 206, headers: { "Content-Type": "video/mp4" } })
      );

      await GET(mediaRequest({ ...camoHeaders, Range: "bytes=0-3" }), params);

      expect(fetchPublicSessionMedia).toHaveBeenCalledWith("/sessions/session-1/media/artifact-1", {
        audience: "github-image-proxy",
        range: "bytes=0-3",
      });
    });

    it("keeps Content-Range on an unsatisfiable range so the caller can recover", async () => {
      vi.mocked(fetchPublicSessionMedia).mockResolvedValue(
        Response.json(
          { error: "Requested range is not satisfiable" },
          { status: 416, headers: { "Content-Range": "bytes */10" } }
        )
      );

      const response = await GET(mediaRequest({ ...camoHeaders, Range: "bytes=100-" }), params);

      expect(response.status).toBe(416);
      expect(response.headers.get("Content-Range")).toBe("bytes */10");
      await expect(response.json()).resolves.toEqual({ error: "Failed to fetch media" });
    });

    it("passes through the control plane's refusal to the image proxy", async () => {
      const response = await GET(mediaRequest(camoHeaders), params);

      expect(response.status).toBe(404);
    });

    it("treats a request matching only one of the headers as anonymous", async () => {
      vi.mocked(controlPlaneUserFetch).mockResolvedValue(
        Response.json({ error: "Unauthorized" }, { status: 401 })
      );

      const response = await GET(mediaRequest({ "User-Agent": "github-camo (a43d42b9)" }), params);

      expect(response.status).toBe(401);
      expect(fetchPublicSessionMedia).toHaveBeenCalledTimes(1);
      expect(fetchPublicSessionMedia).toHaveBeenCalledWith("/sessions/session-1/media/artifact-1", {
        audience: "anonymous",
        range: null,
      });
    });

    it.each([401, 403])(
      "serves a %i caller through the public path when media is public",
      async (status) => {
        vi.mocked(controlPlaneUserFetch).mockResolvedValue(
          Response.json({ error: "denied" }, { status })
        );
        vi.mocked(fetchPublicSessionMedia).mockResolvedValue(
          new Response("png", { headers: { "Content-Type": "image/png" } })
        );

        const response = await GET(mediaRequest(), params);

        expect(fetchPublicSessionMedia).toHaveBeenCalledWith(
          "/sessions/session-1/media/artifact-1",
          { audience: "anonymous", range: null }
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.get("Vary")).toBeNull();
        await expect(response.text()).resolves.toBe("png");
      }
    );

    it("keeps the signed-in refusal when media is not public", async () => {
      vi.mocked(controlPlaneUserFetch).mockResolvedValue(
        Response.json({ error: "denied" }, { status: 403 })
      );

      const response = await GET(mediaRequest(), params);

      expect(response.status).toBe(403);
    });

    it("does not look for a public copy when the signed-in lookup fails otherwise", async () => {
      vi.mocked(controlPlaneUserFetch).mockResolvedValue(new Response("missing", { status: 404 }));

      const response = await GET(mediaRequest(), params);

      expect(response.status).toBe(404);
      expect(fetchPublicSessionMedia).not.toHaveBeenCalled();
    });

    it("keeps the signed-in response private when a session works", async () => {
      vi.mocked(controlPlaneUserFetch).mockResolvedValue(
        new Response("png", { headers: { "Content-Type": "image/png" } })
      );

      const response = await GET(mediaRequest(), params);

      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("Vary")).toBe("Cookie");
      expect(fetchPublicSessionMedia).not.toHaveBeenCalled();
    });
  });
});
