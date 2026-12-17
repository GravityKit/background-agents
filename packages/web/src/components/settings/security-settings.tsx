"use client";

import { useState } from "react";
import useSWR, { mutate } from "swr";
import { toast } from "sonner";
import {
  securitySettingsSchema,
  type MediaAccessMode,
  type SecuritySettings,
} from "@open-inspect/shared/types/security-settings";
import { Button } from "@/components/ui/button";
import { RadioCard } from "@/components/ui/form-controls";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { IntegrationSettingsSkeleton } from "./integrations/integration-settings-skeleton";
import { SettingsCardSection } from "./settings-card-section";

export const SECURITY_SETTINGS_KEY = "/api/security-settings";

const MEDIA_ACCESS_OPTIONS: readonly {
  mode: MediaAccessMode;
  label: string;
  description: string;
}[] = [
  {
    mode: "public",
    label: "Public",
    description:
      "Anyone with a media link can view it, signed in or not. Links are not guessable, but anyone who has one can share it.",
  },
  {
    mode: "github-image-proxy",
    label: "GitHub image proxy",
    description:
      "Only GitHub's image proxy can view media without signing in, so screenshots and videos can be embedded in pull request and issue comments. The proxy is recognized by its request headers, which others can imitate, so anyone with a media link could still fetch it. GitHub may keep copies it has already fetched.",
  },
  {
    mode: "private",
    label: "Private",
    description: "Only signed-in users with access to the session can view its media.",
  },
];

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
  // unless the user has changed the selection.
  const [draft, setDraft] = useState<MediaAccessMode | null>(null);
  const [saving, setSaving] = useState(false);
  const selected = draft ?? settings.mediaAccess;
  const dirty = selected !== settings.mediaAccess;

  const handleSave = async () => {
    setSaving(true);
    try {
      const body: SecuritySettings = { mediaAccess: selected };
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
      description="Who can view screenshots and videos captured by sessions."
    >
      <fieldset disabled={saving} className="min-w-0">
        <legend className="sr-only">Media access</legend>
        <div className="mb-4 space-y-2">
          {MEDIA_ACCESS_OPTIONS.map((option) => (
            <RadioCard
              key={option.mode}
              name="media-access"
              label={option.label}
              description={option.description}
              checked={selected === option.mode}
              onChange={() => setDraft(option.mode)}
            />
          ))}
        </div>
      </fieldset>
      <Button onClick={handleSave} disabled={saving || !dirty}>
        {saving ? "Saving..." : "Save"}
      </Button>
    </SettingsCardSection>
  );
}
