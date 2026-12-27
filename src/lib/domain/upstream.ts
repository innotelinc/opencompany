import fs from "node:fs";
import path from "node:path";

/**
 * Template marketplace: the upstream application templates this project was
 * modelled on, pinned as git submodules under `upstream/`.
 *
 * The submodules are reference copies only — nothing in the application imports
 * from them. Each keeps its own LICENSE in its own directory. CopilotKit
 * Intelligence is separately licensed; it is not included here, and the app
 * connects to a self-hosted deployment for the owner chat only when configured.
 */
export interface UpstreamTemplate {
  id: string;
  name: string;
  repo: string;
  license: string;
  revision: string;
  description: string;
  usedFor: string;
  /** Path in this repository, relative to the project root. */
  path: string;
}

export const UPSTREAM_ROOT = "upstream";

export const UPSTREAM_TEMPLATES: UpstreamTemplate[] = [
  {
    id: "openbot",
    name: "OpenBot",
    repo: "https://github.com/CopilotKit/OpenBot",
    license: "MIT",
    revision: "10f50bb966772b4802f149f6767683558ace91d5",
    description: "Bun monorepo workspace for AI coworkers with approvals, audit and a computer per coworker.",
    usedFor: "Data-model shapes, approval policy ordering, the computer-per-employee boundary and the standing-role prompt block.",
    path: "upstream/openbot",
  },
  {
    id: "openduet",
    name: "OpenDuet",
    repo: "https://github.com/CopilotKit/OpenDuet",
    license: "MIT",
    revision: "3aa593b4fd50c04d1b4407fef884be22256deb9f",
    description: "Proactive agent fork with briefs, routines and asks-before-it-acts approvals.",
    usedFor: "Routine and schedule concepts, human-in-the-loop framing, and what-needs-you reporting.",
    path: "upstream/openduet",
  },
  {
    id: "openmuse",
    name: "OpenMuse (OpenFuse)",
    repo: "https://github.com/CopilotKit/openfuse",
    license: "MIT",
    revision: "40b772eea1684535e26219901ca54fac3ddf9bbb",
    description: "Personal agent with a browser, terminal, files and durable work; the upstream repository is now named OpenFuse.",
    usedFor: "Durable-signal vocabulary, lease-based task recovery, the takeover console and a worker separate from the app.",
    path: "upstream/openmuse",
  },
  {
    id: "opendots",
    name: "OpenDots",
    repo: "https://github.com/CopilotKit/OpenDots",
    license: "MIT",
    revision: "2f2884dfddc668e0496c0dc22707843fbc6292e7",
    description: "Always-on AI coworkers across text, calls and Slack with per-specialist computers and Spaces.",
    usedFor: "Per-employee tool and computer permissions, knowledge Spaces, and approval-before-save.",
    path: "upstream/opendots",
  },
  {
    id: "suparagent",
    name: "Suparagent",
    repo: "https://github.com/Anil-matcha/suparagent",
    license: "Apache-2.0",
    revision: "dc8ccecbc4cb7b64016bc025edf7a3753c05d853",
    description: "Workspace for AI coworkers: named agents, workspaces, routines and approvals.",
    usedFor: "Delegation depth and manager-to-report assignment, the engine adapter boundary, and task attempts.",
    path: "upstream/suparagent",
  },
];

export interface UpstreamTemplateStatus extends UpstreamTemplate {
  checkedOut: boolean;
  hasLicense: boolean;
}

/** A submodule is present when its working tree has a gitfile or .git directory. */
function isCheckedOut(directory: string): boolean {
  try {
    return fs.existsSync(path.join(directory, ".git"));
  } catch {
    return false;
  }
}

function hasLicenseFile(directory: string): boolean {
  try {
    return fs
      .readdirSync(directory)
      .some((entry) => /^(licen[cs]e|copying)(\..*)?$/i.test(entry));
  } catch {
    return false;
  }
}

export function upstreamCatalogue(root = process.cwd()): {
  root: string;
  templates: UpstreamTemplateStatus[];
  checkedOut: number;
} {
  const templates = UPSTREAM_TEMPLATES.map((template) => {
    const directory = path.join(root, template.path);
    return {
      ...template,
      checkedOut: isCheckedOut(directory),
      hasLicense: hasLicenseFile(directory),
    };
  });
  return {
    root: UPSTREAM_ROOT,
    templates,
    checkedOut: templates.filter((template) => template.checkedOut).length,
  };
}
