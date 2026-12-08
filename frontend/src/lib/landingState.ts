import type { AuthIdentity } from "@/lib/authClient";
import type { Lang } from "./lang.ts";

export function landingPrimaryAction(identity: AuthIdentity | null, lang: Lang = "zh") {
  if (identity) {
    return {
      kind: "workspace" as const,
      label: lang === "en" ? "Open Workspace" : "进入工作台",
      to: "/ai/news" as const,
    };
  }
  return {
    kind: "guest" as const,
    label: lang === "en" ? "Continue as Guest" : "以访客身份体验",
  };
}
