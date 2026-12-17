import { securitySettingsSchema } from "@open-inspect/shared/types/security-settings";
import { Hono } from "hono";
import { SecuritySettingsStore } from "../db/security-settings";
import { createLogger } from "../logger";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import type { Env } from "../types";
import { parseBody } from "./body";
import {
  SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  error,
  json,
  requirePermission,
  type UserRouteContext,
} from "./shared";

const logger = createLogger("router:security-settings");

async function handleGet(
  _request: Request,
  _env: Env,
  _params: object,
  ctx: UserRouteContext
): Promise<Response> {
  try {
    return json(await new SecuritySettingsStore(ctx.db).get());
  } catch (cause) {
    logger.error("Failed to fetch security settings", {
      error: cause instanceof Error ? cause : String(cause),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Security settings storage unavailable", 503);
  }
}

async function handlePut(
  request: Request,
  _env: Env,
  _params: object,
  ctx: UserRouteContext
): Promise<Response> {
  const settings = await parseBody(request, securitySettingsSchema, "Invalid security settings");
  if (settings instanceof Response) return settings;

  try {
    await new SecuritySettingsStore(ctx.db).set(settings);
    logger.info("security_settings.updated", {
      event: "security_settings.updated",
      github_image_proxy_media_enabled: settings.githubImageProxyMediaEnabled,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return json(settings);
  } catch (cause) {
    logger.error("Failed to update security settings", {
      error: cause instanceof Error ? cause : String(cause),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Security settings storage unavailable", 503);
  }
}

const SECURITY_SETTINGS_MANAGE = admit({
  ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
  authorization: requirePermission("security_settings.manage"),
  cacheControl: "no-store",
});

export const securitySettingsRoutes = new Hono<ControlPlaneHonoEnv>();

securitySettingsRoutes.get("/security-settings", SECURITY_SETTINGS_MANAGE, (c) =>
  dispatch(c, handleGet)
);
securitySettingsRoutes.put("/security-settings", SECURITY_SETTINGS_MANAGE, (c) =>
  dispatch(c, handlePut)
);
