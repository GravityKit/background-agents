import { NextResponse } from "next/server";
import { controlPlaneUserFetch } from "@/lib/control-plane";
import {
  fetchSessionMediaForGitHubImageProxy,
  isGitHubImageProxyRequest,
} from "@/lib/github-image-proxy";

const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9-]+$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9-]+$/;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; artifactId: string }> }
) {
  const { id: sessionId, artifactId } = await params;
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    return NextResponse.json({ error: "Invalid session ID" }, { status: 400 });
  }
  if (!ARTIFACT_ID_PATTERN.test(artifactId)) {
    return NextResponse.json({ error: "Invalid artifact ID" }, { status: 400 });
  }

  try {
    const range = request.headers.get("Range");
    const mediaPath = `/sessions/${sessionId}/media/${artifactId}`;
    const viaImageProxy = isGitHubImageProxyRequest(request.headers);
    const response = viaImageProxy
      ? await fetchSessionMediaForGitHubImageProxy(mediaPath, { range })
      : range
        ? await controlPlaneUserFetch(mediaPath, { headers: { Range: range } })
        : await controlPlaneUserFetch(mediaPath);
    if (!response.ok) {
      const errorText = await response.text();
      console.error(`Failed to fetch media: ${errorText}`);
      const errorHeaders = new Headers();
      const contentRange = response.headers.get("Content-Range");
      // A 416 reports the object size here, which the caller needs to retry with a valid range.
      if (contentRange) errorHeaders.set("Content-Range", contentRange);
      return NextResponse.json(
        { error: "Failed to fetch media" },
        { status: response.status, headers: errorHeaders }
      );
    }

    // The proxy's copy is shared, so it must not be stored: turning the setting off takes effect
    // on the next fetch.
    const headers = new Headers(
      viaImageProxy
        ? { "Cache-Control": "no-store" }
        : { "Cache-Control": "private, no-store", Vary: "Cookie" }
    );

    for (const headerName of ["Content-Type", "Content-Range", "Accept-Ranges", "ETag"]) {
      const headerValue = response.headers.get(headerName);
      if (headerValue) {
        headers.set(headerName, headerValue);
      }
    }

    return new Response(response.body, {
      status: response.status,
      headers,
    });
  } catch (error) {
    console.error("Failed to fetch media:", error);
    return NextResponse.json({ error: "Failed to fetch media" }, { status: 500 });
  }
}
