import { z } from "zod";

/**
 * Who may fetch session screenshots and videos without a signed-in browser session.
 *
 * - `private`: only signed-in users with access to the session.
 * - `github-image-proxy`: also GitHub's image proxy (camo), so media can be embedded in GitHub
 *   PR and issue comments.
 * - `public`: also anyone else.
 */
export const MEDIA_ACCESS_MODES = ["private", "github-image-proxy", "public"] as const;

export type MediaAccessMode = (typeof MEDIA_ACCESS_MODES)[number];

export const securitySettingsSchema = z.strictObject({
  mediaAccess: z.enum(MEDIA_ACCESS_MODES, {
    error: `mediaAccess must be one of: ${MEDIA_ACCESS_MODES.join(", ")}`,
  }),
});

export type SecuritySettings = z.infer<typeof securitySettingsSchema>;

export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = {
  mediaAccess: "private",
};

/** Callers that reach session media without a browser session. */
export const PUBLIC_MEDIA_AUDIENCES = ["github-image-proxy", "anonymous"] as const;

export type PublicMediaAudience = (typeof PUBLIC_MEDIA_AUDIENCES)[number];

/** Whether the media access mode serves session media to a caller without a browser session. */
export function mediaAccessPermits(mode: MediaAccessMode, audience: PublicMediaAudience): boolean {
  if (mode === "public") return true;
  return mode === "github-image-proxy" && audience === "github-image-proxy";
}
