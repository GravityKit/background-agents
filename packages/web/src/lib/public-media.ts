import type { PublicMediaAudience } from "@open-inspect/shared/types/security-settings";
import { dispatchWebServiceRequest } from "./control-plane-service";
import { getCorrelationLogFields } from "./request-correlation";
import { getRequestCorrelation } from "./request-context";

/** `User-Agent` of GitHub's image proxy (camo), e.g. `github-camo (a43d42b9)`. */
const CAMO_USER_AGENT_PATTERN = /^github-camo \([0-9a-f]+\)$/i;
/** A `Via` entry the proxy adds, e.g. `HTTP/1.1 github-camo (a43d42b9)`. */
const CAMO_VIA_ENTRY_PATTERN = /^(?:HTTP\/)?1\.1 github-camo \([0-9a-f]+\)$/i;

/**
 * Whether a request claims to come from GitHub's image proxy.
 *
 * Both headers are client-supplied and trivially forged, so this only selects the unauthenticated
 * media path; whether that path serves anything is the workspace's security setting.
 */
export function isGitHubImageProxyRequest(headers: Headers): boolean {
  const userAgent = headers.get("user-agent")?.trim();
  const via = headers.get("via");
  if (!userAgent || !via || !CAMO_USER_AGENT_PATTERN.test(userAgent)) return false;
  return via.split(",").some((entry) => CAMO_VIA_ENTRY_PATTERN.test(entry.trim()));
}

/**
 * Fetch session media from the control plane for a caller without a browser session. The control
 * plane serves it only if the workspace's media access setting admits that `audience`.
 */
export async function fetchPublicSessionMedia(
  mediaPath: string,
  { audience, range }: { audience: PublicMediaAudience; range?: string | null }
): Promise<Response> {
  const correlation = await getRequestCorrelation();
  return dispatchWebServiceRequest({
    method: "GET",
    path: `/internal/public-media/${audience}${mediaPath}`,
    headers: range ? { Range: range } : undefined,
    traceId: correlation.traceId,
    correlationFields: getCorrelationLogFields(correlation),
    // The body is returned to the caller unread; the header timeout must not outlive the headers.
    streamResponse: true,
  });
}
