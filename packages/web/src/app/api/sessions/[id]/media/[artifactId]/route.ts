import { NextResponse } from "next/server";
import { controlPlaneUserFetch } from "@/lib/control-plane";
import { fetchPublicSessionMedia, isGitHubImageProxyRequest } from "@/lib/public-media";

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
    let response: Response;
    let servedWithoutSession = false;
    if (isGitHubImageProxyRequest(request.headers)) {
      response = await fetchPublicSessionMedia(mediaPath, {
        audience: "github-image-proxy",
        range,
      });
      servedWithoutSession = true;
    } else {
      response = range
        ? await controlPlaneUserFetch(mediaPath, { headers: { Range: range } })
        : await controlPlaneUserFetch(mediaPath);
      if (response.status === 401 || response.status === 403) {
        // No usable session: serve the media only if the workspace makes it public. Otherwise the
        // refusal above stands.
        const publicResponse = await fetchPublicSessionMedia(mediaPath, {
          audience: "anonymous",
          range,
        });
        if (publicResponse.ok) {
          response = publicResponse;
          servedWithoutSession = true;
        } else {
          await publicResponse.body?.cancel();
        }
      }
    }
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

    // A copy served without a session may be shared, so it must not be stored: tightening the
    // setting takes effect on the next fetch.
    const headers = new Headers(
      servedWithoutSession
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
