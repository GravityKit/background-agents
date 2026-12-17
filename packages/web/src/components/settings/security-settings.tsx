"use client";

import { useState } from "react";
import useSWR, { mutate } from "swr";
import { toast } from "sonner";
import {
  securitySettingsSchema,
  type SecuritySettings,
} from "@open-inspect/shared/types/security-settings";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { IntegrationSettingsSkeleton } from "./integrations/integration-settings-skeleton";
import { SettingsCardSection } from "./settings-card-section";

export const SECURITY_SETTINGS_KEY = "/api/security-settings";

/** Workspace security controls, shown to holders of `security_settings.manage`. */
export function SecuritySettingsPage() {
  const { data, error, isLoading } = useSWR<unknown>(SECURITY_SETTINGS_KEY);

  if (isLoading) return <IntegrationSettingsSkeleton />;

  const parsed = securitySettingsSchema.safeParse(data);
  if (error || !parsed.success) {
    return (
      <div role="alert" className="border border-destructive/40 rounded-md p-5 text-sm">
        Unable to load security settings. Refresh the page to try again.
      </div>
    );
  }

  return (
    <div>
      <h2 className="text-xl font-semibold text-foreground mb-1">Security</h2>
      <p className="text-sm text-muted-foreground mb-6">
        Control how session data may be accessed outside a signed-in browser.
      </p>
      <MediaAccessSection settings={parsed.data} />
    </div>
  );
}

function MediaAccessSection({ settings }: { settings: SecuritySettings }) {
  // An unsaved choice is kept apart from the stored value, so a refresh shows what is stored
  // unless the user has changed the switch.
  const [draft, setDraft] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const enabled = draft ?? settings.githubImageProxyMediaEnabled;
  const dirty = enabled !== settings.githubImageProxyMediaEnabled;

  const handleSave = async () => {
    setSaving(true);
    try {
      const body: SecuritySettings = { githubImageProxyMediaEnabled: enabled };
      const res = await browserApiFetch(SECURITY_SETTINGS_KEY, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        await mutate(SECURITY_SETTINGS_KEY);
        setDraft(null);
        toast.success("Settings saved.");
      } else {
        const data = await res.json().catch(() => null);
        toast.error(data?.error || "Failed to save settings");
      }
    } catch {
      toast.error("Failed to save settings");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsCardSection
      title="Media access"
      description="Screenshots and videos captured by sessions."
    >
      <div className="flex items-start justify-between gap-4 mb-4">
        <div>
          <label htmlFor="github-image-proxy-media" className="text-sm font-medium text-foreground">
            Enable public media access through GitHub image proxy
          </label>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Lets session screenshots and videos be embedded in GitHub pull request and issue
            comments. GitHub fetches embedded images through its image proxy without signing in, so
            when this is on, media is served without a session to any request that identifies as
            that proxy. Anyone with a media link can fetch it by sending the same headers, and
            GitHub may keep copies it has already fetched. Leave off unless you embed media on
            GitHub.
          </p>
        </div>
        <Switch
          id="github-image-proxy-media"
          checked={enabled}
          onCheckedChange={setDraft}
          disabled={saving}
        />
      </div>
      <Button onClick={handleSave} disabled={saving || !dirty}>
        {saving ? "Saving..." : "Save"}
      </Button>
    </SettingsCardSection>
  );
}
