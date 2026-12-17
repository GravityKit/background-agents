import { z } from "zod";

export const securitySettingsSchema = z.strictObject({
  /**
   * Serve session media to GitHub's image proxy (camo) without a browser session, so screenshots
   * and videos can be embedded in GitHub PR and issue comments.
   */
  githubImageProxyMediaEnabled: z.boolean({
    error: "githubImageProxyMediaEnabled must be a boolean",
  }),
});

export type SecuritySettings = z.infer<typeof securitySettingsSchema>;

export const DEFAULT_SECURITY_SETTINGS: SecuritySettings = {
  githubImageProxyMediaEnabled: false,
};
