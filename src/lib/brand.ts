import { getConfig } from "@/lib/config";

/**
 * Platform brand shown in the console shell and page titles. In Crewline-only
 * mode the console runs as Crewline Company OS; otherwise it keeps the OPENco.
 * brand.
 */
export interface Brand {
  key: "crewline" | "openco";
  name: string;
  mark: string;
  tagline: string;
  credit: string;
  title: string;
  description: string;
  signInTitle: string;
}

export function getBrand(): Brand {
  if (getConfig().crewline.enabled) {
    return {
      key: "crewline",
      name: "Crewline",
      mark: "CR",
      tagline: "Company OS",
      credit: "Crewline workspace",
      title: "Crewline — Company OS",
      description:
        "Crewline Company OS: AI employees run authorized work while the owner keeps authority. Every action is checked, approved and audited.",
      signInTitle: "Sign in — Crewline",
    };
  }
  return {
    key: "openco",
    name: "OPENco.",
    mark: "O",
    tagline: "AI company platform",
    credit: "by Innotel Labs",
    title: "OPENco. — run your company with AI employees",
    description:
      "An AI company platform by Innotel Labs: OpenMaus controls the work, CopilotKit gives the owner a chat surface, and every action is checked, approved and audited.",
    signInTitle: "Sign in — OPENco.",
  };
}
