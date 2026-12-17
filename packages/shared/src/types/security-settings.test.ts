import { describe, expect, it } from "vitest";
import {
  mediaAccessPermits,
  MEDIA_ACCESS_MODES,
  PUBLIC_MEDIA_AUDIENCES,
  securitySettingsSchema,
} from "./security-settings";

describe("mediaAccessPermits", () => {
  it.each([
    ["private", "github-image-proxy", false],
    ["private", "anonymous", false],
    ["github-image-proxy", "github-image-proxy", true],
    ["github-image-proxy", "anonymous", false],
    ["public", "github-image-proxy", true],
    ["public", "anonymous", true],
  ] as const)("%s mode, %s audience: %s", (mode, audience, permitted) => {
    expect(mediaAccessPermits(mode, audience)).toBe(permitted);
  });

  it("decides every mode and audience", () => {
    expect(MEDIA_ACCESS_MODES.length * PUBLIC_MEDIA_AUDIENCES.length).toBe(6);
  });
});

describe("securitySettingsSchema", () => {
  it("accepts each mode and nothing else", () => {
    for (const mediaAccess of MEDIA_ACCESS_MODES) {
      expect(securitySettingsSchema.safeParse({ mediaAccess }).success).toBe(true);
    }
    expect(securitySettingsSchema.safeParse({ mediaAccess: "everyone" }).success).toBe(false);
    expect(securitySettingsSchema.safeParse({}).success).toBe(false);
    expect(securitySettingsSchema.safeParse({ mediaAccess: "public", extra: 1 }).success).toBe(
      false
    );
  });
});
