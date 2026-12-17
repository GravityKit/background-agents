import { settingsProxy } from "@/lib/settings-proxy";

export const { GET, PUT } = settingsProxy<Record<string, never>>(
  () => "/security-settings",
  "security settings"
);
