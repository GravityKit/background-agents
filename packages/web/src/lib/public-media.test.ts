import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ dispatchWebServiceRequest: vi.fn() }));

vi.mock("./control-plane-service", () => ({
  dispatchWebServiceRequest: mocks.dispatchWebServiceRequest,
}));
vi.mock("./request-context", () => ({
  getRequestCorrelation: async () => ({ traceId: "trace-1", requestId: "req-1" }),
}));

import { fetchPublicSessionMedia, isGitHubImageProxyRequest } from "./public-media";

function headers(init: Record<string, string>): Headers {
  return new Headers(init);
}

describe("isGitHubImageProxyRequest", () => {
  it("accepts the user agent and Via header GitHub's image proxy sends", () => {
    expect(
      isGitHubImageProxyRequest(
        headers({ "user-agent": "github-camo (a43d42b9)", via: "HTTP/1.1 github-camo (a43d42b9)" })
      )
    ).toBe(true);
  });

  it("accepts the proxy among other Via entries", () => {
    expect(
      isGitHubImageProxyRequest(
        headers({
          "user-agent": "github-camo (a43d42b9)",
          via: "1.1 vegur, HTTP/1.1 github-camo (a43d42b9)",
        })
      )
    ).toBe(true);
  });

  it.each([
    ["no headers", {}],
    ["only the user agent", { "user-agent": "github-camo (a43d42b9)" }],
    ["only the Via header", { via: "HTTP/1.1 github-camo (a43d42b9)" }],
    [
      "a browser user agent",
      { "user-agent": "Mozilla/5.0", via: "HTTP/1.1 github-camo (a43d42b9)" },
    ],
    ["an unrelated Via header", { "user-agent": "github-camo (a43d42b9)", via: "1.1 some-proxy" }],
    [
      "a user agent that merely contains the name",
      { "user-agent": "evil github-camo (a43d42b9)", via: "HTTP/1.1 github-camo (a43d42b9)" },
    ],
    [
      "a Via entry that merely contains the name",
      { "user-agent": "github-camo (a43d42b9)", via: "HTTP/1.1 not-github-camo (a43d42b9)" },
    ],
  ])("rejects %s", (_name, init) => {
    expect(isGitHubImageProxyRequest(headers(init))).toBe(false);
  });
});

describe("fetchPublicSessionMedia", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.dispatchWebServiceRequest.mockResolvedValue(new Response("ok"));
  });

  it.each(["github-image-proxy", "anonymous"] as const)(
    "calls the control plane's public media route for the %s audience as the web service",
    async (audience) => {
      await fetchPublicSessionMedia("/sessions/s1/media/a1", { audience, range: "bytes=0-9" });

      expect(mocks.dispatchWebServiceRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "GET",
          path: `/internal/public-media/${audience}/sessions/s1/media/a1`,
          headers: { Range: "bytes=0-9" },
          traceId: "trace-1",
          streamResponse: true,
        })
      );
    }
  );

  it("sends no Range header when the request had none", async () => {
    await fetchPublicSessionMedia("/sessions/s1/media/a1", { audience: "anonymous" });

    expect(mocks.dispatchWebServiceRequest.mock.calls[0][0].headers).toBeUndefined();
  });
});
