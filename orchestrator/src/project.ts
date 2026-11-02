import { join } from "node:path";
import { EFFORTS, MODELS, PHASES, ROLES, type Config, type Effort, type Model, type Phase, type Role } from "./config.js";
import type { Sys } from "./sys.js";
import { ConfigError, Validator, describe, isMapping, parseYaml, type Obj } from "./validate.js";

// Per-project settings: <project>/.agents/project.yaml (CONCEPT.md section 9.4).

export const PROJECT_FILE = ".agents/project.yaml";
export const PROJECT_VERSION = 1;
export const TRACKS = ["fe", "be"] as const;
export type Track = (typeof TRACKS)[number];

/** `owner/name` on GitHub. */
export const GITHUB_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface Project {
  version: number;
  baseBranch: string;
  /** The one verify command, also run by GitHub CI. */
  checks: string;
  /** QA's {tests} globs. */
  tests: string[];
  /** Folder globs per track; only tracks the project has. */
  tracks: Partial<Record<Track, string[]>>;
  github: { repo: string };
  /** Overrides of config.yaml; absent = use the global value. */
  budgetUsd?: number;
  pauseAfter?: Phase[];
  mcpExtra: Record<string, Obj>;
  roles: Partial<Record<Role, Partial<{ model: Model; effort: Effort }>>>;
}

/** Top folder of the git repo containing the current directory, or null outside one. */
export async function gitRoot(sys: Sys): Promise<string | null> {
  const r = await sys.exec("git", ["-C", sys.cwd, "rev-parse", "--show-toplevel"]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/** Reads and validates .agents/project.yaml under `root`. Returns null when it doesn't exist. */
export async function loadProject(sys: Sys, root: string): Promise<Project | null> {
  const file = join(root, PROJECT_FILE);
  const text = await sys.readFile(file);
  return text === null ? null : parseProject(text, file);
}

/** Parses and validates project.yaml text. Throws ConfigError listing every problem found. */
export function parseProject(text: string, file = PROJECT_FILE): Project {
  const raw = parseYaml(text, file);
  const v = new Validator();
  const project = readProject(v, raw);
  if (v.problems.length) throw new ConfigError(file, v.problems);
  return project;
}

/** Global config with the project's overrides applied (project values win). */
export function applyProject(config: Config, project: Project): Config {
  const roles = { ...config.roles };
  for (const [role, o] of Object.entries(project.roles) as [Role, Project["roles"][Role]][]) {
    roles[role] = { ...roles[role], ...o };
  }
  return {
    ...config,
    defaults: {
      ...config.defaults,
      budgetUsd: project.budgetUsd ?? config.defaults.budgetUsd,
      pauseAfter: project.pauseAfter ?? config.defaults.pauseAfter,
    },
    roles,
  };
}

function readProject(v: Validator, raw: unknown): Project {
  const top = v.obj(
    raw,
    "",
    ["version", "base_branch", "checks", "tests", "tracks", "github"],
    ["budget_usd", "pause_after", "mcp_extra", "roles"],
  );
  if (top.version !== undefined && top.version !== PROJECT_VERSION) {
    v.fail("version", `this mas understands version ${PROJECT_VERSION}, got ${describe(top.version)}`);
  }
  const glob = (value: unknown, path: string) => v.str(value, path);
  const nonEmpty = (value: unknown, path: string) => {
    const items = v.list(value, path, glob);
    if (Array.isArray(value) && items.length === 0) v.fail(path, "empty list");
    return items;
  };

  const tracksRaw = v.obj(top.tracks, "tracks", [], TRACKS);
  const tracks: Project["tracks"] = {};
  for (const t of TRACKS) if (t in tracksRaw) tracks[t] = nonEmpty(tracksRaw[t], `tracks.${t}`);
  if (isMapping(top.tracks) && Object.keys(tracks).length === 0) {
    v.fail("tracks", `needs at least one of ${TRACKS.join(", ")}`);
  }
  const shared = (tracks.fe ?? []).filter((g) => tracks.be?.includes(g));
  if (shared.length) v.fail("tracks", `fe and be both own ${shared.join(", ")}`);

  const github = v.obj(top.github, "github", ["repo"]);
  const repo = v.str(github.repo, "github.repo");
  if (repo && !GITHUB_REPO.test(repo)) v.fail("github.repo", `expected owner/name, got ${JSON.stringify(repo)}`);

  const mcpRaw = top.mcp_extra === undefined ? {} : v.map(top.mcp_extra, "mcp_extra");
  const mcpExtra: Record<string, Obj> = {};
  for (const [name, server] of Object.entries(mcpRaw)) mcpExtra[name] = v.map(server, `mcp_extra.${name}`);

  const rolesRaw = top.roles === undefined ? {} : v.obj(top.roles, "roles", [], ROLES);
  const roles: Project["roles"] = {};
  for (const [role, value] of Object.entries(rolesRaw) as [Role, unknown][]) {
    const path = `roles.${role}`;
    const o = v.obj(value, path, [], ["model", "effort"]);
    if (isMapping(value) && Object.keys(o).length === 0) {
      v.fail(path, "needs model and/or effort");
    }
    roles[role] = {
      ...(o.model !== undefined && { model: v.oneOf(o.model, `${path}.model`, MODELS) }),
      ...(o.effort !== undefined && { effort: v.oneOf(o.effort, `${path}.effort`, EFFORTS) }),
    };
  }

  return {
    version: PROJECT_VERSION,
    baseBranch: v.str(top.base_branch, "base_branch"),
    checks: v.str(top.checks, "checks"),
    tests: nonEmpty(top.tests, "tests"),
    tracks,
    github: { repo },
    ...(top.budget_usd !== undefined && {
      budgetUsd: v.num(top.budget_usd, "budget_usd", (n) => n > 0, "a positive number"),
    }),
    ...(top.pause_after !== undefined && {
      pauseAfter: v.list(top.pause_after, "pause_after", (x, p) => v.oneOf(x, p, PHASES)),
    }),
    mcpExtra,
    roles,
  };
}
