import type { Metadata } from "next";
import { requireUser } from "@/lib/auth";
import { requireModule } from "@/lib/access";
import { getConfig } from "@/lib/config/store";
import { providerKeys } from "@/lib/meetings/reader";
import { viewerFor } from "@/lib/meetings/service";
import { SettingsScreen } from "../_ui/settings";

export const metadata: Metadata = { title: "AI & settings" };

export default async function MeetingsSettingsPage() {
  const user = await requireUser();
  await requireModule(user.id, "meetings.settings");
  const [config, keys, v] = await Promise.all([getConfig(), providerKeys(), viewerFor(user)]);
  return (
    <SettingsScreen
      canEdit={v.configures}
      keys={keys}
      initial={{
        enabled: config["meetings.ai.enabled"],
        provider: config["meetings.ai.provider"] === "openai" ? "openai" : "anthropic",
        anthropicModel: config["meetings.ai.anthropicModel"],
        openaiModel: config["meetings.ai.openaiModel"],
        dueDays: config["meetings.suggest.dueDays"],
        priority: config["meetings.suggest.priority"],
      }}
    />
  );
}
