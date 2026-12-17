import {
  mediaAccessPermits,
  PUBLIC_MEDIA_AUDIENCES,
} from "@open-inspect/shared/types/security-settings";
import { Hono } from "hono";
import { z } from "zod";
import { admit } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import { SecuritySettingsStore } from "../db/security-settings";
import { createLogger } from "../logger";
import { isSupportedScreenshotMimeType, isSupportedVideoMimeType } from "../media";
import type { NormalizedArtifactResponse } from "../session/artifacts";
import type { ObjectStorageMetadata } from "../storage/object-storage";
import type { Env } from "../types";
import { parseByteRangeHeader, type ByteRange } from "./requests/byte-range";
import {
  createPartialStoredObjectResponse,
  createRangeNotSatisfiableResponse,
  createStoredObjectResponse,
} from "./responses/stored-object-response";
import { getSessionArtifactFromRuntime } from "./session-media-artifacts";
import {
  error,
  GITHUB_USER_OR_SERVICE_ROUTE,
  NO_AUTHORIZATION,
  requireSession,
  SCM_AGNOSTIC_WEB_SERVICE_ROUTE,
} from "./shared";
import { type SessionRouteContext, dispatchSession } from "./session-route";
const logger = createLogger("router:session-media");

function getMediaMimeType(
  artifact: NormalizedArtifactResponse
): "image/png" | "image/jpeg" | "image/webp" | "video/mp4" | null {
  const mimeType = artifact.metadata?.mimeType;
  if (typeof mimeType !== "string") return null;
  if (isSupportedScreenshotMimeType(mimeType) || isSupportedVideoMimeType(mimeType)) {
    return mimeType;
  }
  return null;
}

function getStoredContentType(metadata: ObjectStorageMetadata): string | null {
  const headers = new Headers();
  metadata.writeHttpMetadata(headers);
  return headers.get("Content-Type");
}

function resolveMediaContentType(
  artifact: NormalizedArtifactResponse,
  metadata: ObjectStorageMetadata
): string | null {
  const storedContentType = getStoredContentType(metadata);
  if (
    storedContentType &&
    (isSupportedScreenshotMimeType(storedContentType) ||
      isSupportedVideoMimeType(storedContentType))
  ) {
    return storedContentType;
  }
  return getMediaMimeType(artifact);
}

export async function handleMediaGet(
  request: Request,
  env: Env,
  params: { id: string; artifactId: string },
  ctx: SessionRouteContext
): Promise<Response> {
  const sessionId = params.id;
  const artifactId = params.artifactId;
  if (!sessionId || !artifactId) {
    return error("Session ID and artifact ID are required", 400);
  }
  const storage = env.MEDIA_BUCKET;
  if (!/^[A-Za-z0-9-]+$/.test(artifactId)) {
    return error("Invalid artifact ID", 400);
  }

  const artifact = await getSessionArtifactFromRuntime(sessionId, artifactId, ctx);
  if (artifact instanceof Response) return artifact;
  if (!artifact || (artifact.type !== "screenshot" && artifact.type !== "video") || !artifact.url) {
    return error("Media artifact not found", 404);
  }
  const rangeHeader = request.headers.get("Range");
  let body: ReadableStream;
  let metadata: ObjectStorageMetadata;
  let range: ByteRange | null = null;

  if (rangeHeader) {
    const head = await storage.head(artifact.url);
    if (!head) {
      logger.warn("media.stream.object_missing", {
        session_id: sessionId,
        artifact_id: artifactId,
        object_key: artifact.url,
        request_id: ctx.request_id,
        trace_id: ctx.trace_id,
      });
      return error("Media artifact not found", 404);
    }
    range = parseByteRangeHeader(rangeHeader, head.size);
    if (!range) return createRangeNotSatisfiableResponse(head.size);

    const object = await storage.get(artifact.url, {
      range: { offset: range.start, length: range.length },
    });
    if (!object) {
      logger.warn("media.stream.object_missing", {
        session_id: sessionId,
        artifact_id: artifactId,
        object_key: artifact.url,
        request_id: ctx.request_id,
        trace_id: ctx.trace_id,
      });
      return error("Media artifact not found", 404);
    }
    body = object.body;
    metadata = head;
  } else {
    const object = await storage.get(artifact.url);
    if (!object) {
      logger.warn("media.stream.object_missing", {
        session_id: sessionId,
        artifact_id: artifactId,
        object_key: artifact.url,
        request_id: ctx.request_id,
        trace_id: ctx.trace_id,
      });
      return error("Media artifact not found", 404);
    }
    body = object.body;
    metadata = object;
  }

  const contentType = resolveMediaContentType(artifact, metadata);
  if (!contentType) {
    logger.error("media.stream.invalid_metadata", {
      session_id: sessionId,
      artifact_id: artifactId,
      object_key: artifact.url,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Media artifact is invalid", 500);
  }

  return range
    ? createPartialStoredObjectResponse(body, metadata, contentType, range)
    : createStoredObjectResponse(body, metadata, contentType);
}

export const sessionMediaStreamRoutes = new Hono<ControlPlaneHonoEnv>();

sessionMediaStreamRoutes.get(
  "/sessions/:id/media/:artifactId",
  admit({
    ...GITHUB_USER_OR_SERVICE_ROUTE,
    authorization: requireSession("read", {
      actorlessGrants: [{ service: "slack-bot" }],
    }),
  }),
  (c) => dispatchSession(c, handleMediaGet)
);

const publicMediaAudienceSchema = z.enum(PUBLIC_MEDIA_AUDIENCES);

async function handlePublicMediaGet(
  request: Request,
  env: Env,
  params: { audience: string; id: string; artifactId: string },
  ctx: SessionRouteContext
): Promise<Response> {
  const audience = publicMediaAudienceSchema.safeParse(params.audience);
  const settings = await new SecuritySettingsStore(ctx.db).get();
  if (!audience.success || !mediaAccessPermits(settings.mediaAccess, audience.data)) {
    // Indistinguishable from a missing artifact, so the setting never reveals which media exists.
    return error("Media artifact not found", 404);
  }
  return handleMediaGet(request, env, params, ctx);
}

/**
 * Session media for a caller without a browser session. The web app calls this for a request it
 * recognized as GitHub's image proxy, or for one with no usable session, naming which in
 * `:audience`; whether the workspace serves that audience is decided here, from the stored
 * security setting.
 */
sessionMediaStreamRoutes.get(
  "/internal/public-media/:audience/sessions/:id/media/:artifactId",
  admit({
    ...SCM_AGNOSTIC_WEB_SERVICE_ROUTE,
    authorization: NO_AUTHORIZATION,
    cacheControl: "no-store",
  }),
  (c) => dispatchSession(c, handlePublicMediaGet)
);
