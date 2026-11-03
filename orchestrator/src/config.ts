import { join } from "node:path";
import { ConfigError, Validator, describe, parseYaml } from "./validate.js";
import type { Sys } from "./sys.js";

export { ConfigError };

// Loads and validates ~/Development/mas/config.yaml (CONCEPT.md section 9.3).
// Validation is strict: unknown keys are errors, so a typo never silently falls back to a default.

export const CONFIG_FILE = "config.yaml";
export const CONFIG_VERSION = 1;

/** fable-5.1 is unused in config.yaml; it is meant for per-project overrides (CONCEPT.md sections 9.1, 9.4). */
export const MODELS = ["opus-5.5", "sonnet-5.5", "fable-5.1"] as const;
/** Claude model IDs for the names used in config.yaml. */
export const MODEL_IDS = {
  "opus-5.5": "claude-opus-5-5",
  "sonnet-5.5": "claude-sonnet-5-5",
  "fable-5.1": "claude-fable-5-1",
} as const satisfies Record<(typeof MODELS)[number], string>;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const ROLES = [
  "architect", "ux", "fe-dev", "be-dev", "qa", "reviewer", "security", "devops", "librarian",
] as const;
export const PHASES = [
  "intake", "clarify", "design", "planning", "implementation", "testing",
  "reviewing", "security_audit", "acceptance", "publish", "deploy", "save_kb",
] as const;
export const COMPLEXITIES = ["trivial", "standard", "complex", "critical"] as const;
export const LIMITS = [
  "major_retries", "minor_rounds", "format_fixes", "blockers", "refusal_retries", "user_rejections",
] as const;
/** Phase owners that are not roles. */
export const NON_ROLE_OWNERS = ["user", "orchestrator"] as const;

export type Model = (typeof MODELS)[number];
export type Effort = (typeof EFFORTS)[number];
export type Role = (typeof ROLES)[number];
export type Phase = (typeof PHASES)[number];
export type Complexity = (typeof COMPLEXITIES)[number];

export interface ModelChoice {
  model: Model;
  effort: Effort;
}

export interface RoleConfig extends ModelChoice {
  mcp: string[];
  cli: string[];
  kb: "none" | "read" | "read-write";
}

export interface PhaseConfig {
  /** One or more roles (parallel tracks), or the user / the orchestrator itself. */
  owner: Role | Role[] | (typeof NON_ROLE_OWNERS)[number];
  contributors: Role[];
  mandatory: boolean;
  interactive: boolean;
  parallel: boolean;
  skills: string[];
  approval: "never" | "always";
  /** Model of an interactive session owned by the user (e.g. Clarify); required when interactive. */
  session?: ModelChoice;
}

/** USD per 1M tokens (CONCEPT.md section 9.1). */
export interface Price {
  input: number;
  output: number;
}

export interface Config {
  version: number;
  claude: {
    command: string;
    preflight: string;
    apiKeyHelper: string;
    /** Keychain item named by apiKeyHelper's `-s`. */
    keychainService: string;
  };
  /** `path` has `~` expanded. */
  knowledgeBase: { path: string; remote: string };
  defaults: { budgetUsd: number; pauseAfter: Phase[]; notify: "macos" | "none" };
  roles: Record<Role, RoleConfig>;
  writePaths: Record<Role, string[]>;
  phases: Record<Phase, PhaseConfig>;
  complexity: Record<Complexity, ModelChoice>;
  prices: Record<Model, Price>;
  limits: Record<(typeof LIMITS)[number], number> & { budgetWarnAt: number };
}

/** Reads and validates config.yaml from the mas repo root. Throws ConfigError. */
export async function loadConfig(sys: Sys, masRoot: string): Promise<Config> {
  const file = join(masRoot, CONFIG_FILE);
  const text = await sys.readFile(file);
  if (text === null) throw new ConfigError(file, ["file not found"]);
  return parseConfig(text, sys.home, file);
}

/** Parses and validates config.yaml text. Throws ConfigError listing every problem found. */
export function parseConfig(text: string, home: string, file = CONFIG_FILE): Config {
  const raw = parseYaml(text, file);
  const v = new Validator();
  const config = readConfig(v, raw, home);
  if (v.problems.length) throw new ConfigError(file, v.problems);
  return config;
}

/** Keychain service named in an api_key_helper command (`-s <service>`). */
export function keychainService(helper: string): string | null {
  return /(?:^|\s)-s\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(helper)?.slice(1).find(Boolean) ?? null;
}

export function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

function readConfig(v: Validator, raw: unknown, home: string): Config {
  const top = v.obj(raw, "", [
    "version", "claude", "knowledge_base", "defaults", "roles", "write_paths", "phases", "complexity", "prices", "limits",
  ]);
  if (top.version !== undefined && top.version !== CONFIG_VERSION) {
    v.fail("version", `this mas understands version ${CONFIG_VERSION}, got ${describe(top.version)}`);
  }

  const claude = v.obj(top.claude, "claude", ["command", "preflight", "api_key_helper"]);
  const apiKeyHelper = v.str(claude.api_key_helper, "claude.api_key_helper");
  if (apiKeyHelper && !keychainService(apiKeyHelper)) {
    v.fail("claude.api_key_helper", "must name the Keychain item with -s <service>");
  }
  const kb = v.obj(top.knowledge_base, "knowledge_base", ["path", "remote"]);
  const defaults = v.obj(top.defaults, "defaults", ["budget_usd", "pause_after", "notify"]);
  const limits = v.obj(top.limits, "limits", [...LIMITS, "budget_warn_at"]);

  const modelChoice = (keys: readonly string[]) => (value: unknown, path: string) => {
    const o = v.obj(value, path, ["model", "effort"], keys);
    return { o, model: v.oneOf(o.model, `${path}.model`, MODELS), effort: v.oneOf(o.effort, `${path}.effort`, EFFORTS) };
  };
  const role = (value: unknown, path: string) => v.oneOf(value, path, ROLES);
  const name = (value: unknown, path: string) => v.str(value, path);

  const config: Config = {
    version: CONFIG_VERSION,
    claude: {
      command: absolute(v, claude.command, "claude.command"),
      preflight: absolute(v, claude.preflight, "claude.preflight"),
      apiKeyHelper,
      keychainService: keychainService(apiKeyHelper) ?? "",
    },
    knowledgeBase: {
      path: expandHome(absolute(v, kb.path, "knowledge_base.path", true), home),
      remote: v.str(kb.remote, "knowledge_base.remote"),
    },
    defaults: {
      budgetUsd: v.num(defaults.budget_usd, "defaults.budget_usd", (n) => n > 0, "a positive number"),
      pauseAfter: v.list(defaults.pause_after, "defaults.pause_after", (x, p) => v.oneOf(x, p, PHASES)),
      notify: v.oneOf(defaults.notify, "defaults.notify", ["macos", "none"] as const),
    },
    roles: v.record(top.roles, "roles", ROLES, (value, path) => {
      const { o, model, effort } = modelChoice(["mcp", "cli", "kb"])(value, path);
      return {
        model,
        effort,
        mcp: v.list(o.mcp, `${path}.mcp`, name),
        cli: v.list(o.cli, `${path}.cli`, name),
        kb: o.kb === undefined ? "none" : v.oneOf(o.kb, `${path}.kb`, ["none", "read", "read-write"] as const),
      };
    }),
    writePaths: v.record(top.write_paths, "write_paths", ROLES, (value, path) => {
      const paths = v.list(value, path, name);
      if (Array.isArray(value) && !paths.includes("staging")) v.fail(path, "must include 'staging'");
      return paths;
    }),
    phases: v.record(top.phases, "phases", PHASES, (value, path) => {
      const o = v.obj(value, path, ["owner"], ["contributors", "mandatory", "interactive", "parallel", "skills", "approval", "model", "effort"]);
      const owner = Array.isArray(o.owner)
        ? v.list(o.owner, `${path}.owner`, role)
        : v.oneOf(o.owner, `${path}.owner`, [...ROLES, ...NON_ROLE_OWNERS]);
      if (Array.isArray(owner) && owner.length === 0) v.fail(`${path}.owner`, "empty list");
      const parallel = v.bool(o.parallel, `${path}.parallel`);
      if (parallel && !(Array.isArray(owner) && owner.length !== 1)) {
        v.fail(`${path}.parallel`, "needs a list of two or more owners");
      }
      const interactive = v.bool(o.interactive, `${path}.interactive`);
      if (interactive && (o.model === undefined || o.effort === undefined)) v.fail(path, "an interactive phase needs model and effort");
      if (!interactive && (o.model !== undefined || o.effort !== undefined)) v.fail(path, "model and effort are only for interactive phases (roles have their own)");
      return {
        owner,
        contributors: v.list(o.contributors, `${path}.contributors`, role),
        mandatory: v.bool(o.mandatory, `${path}.mandatory`),
        interactive,
        parallel,
        skills: v.list(o.skills, `${path}.skills`, name),
        approval: o.approval === undefined ? "never" : v.oneOf(o.approval, `${path}.approval`, ["never", "always"] as const),
        ...(interactive && o.model !== undefined && o.effort !== undefined && {
          session: { model: v.oneOf(o.model, `${path}.model`, MODELS), effort: v.oneOf(o.effort, `${path}.effort`, EFFORTS) },
        }),
      };
    }),
    complexity: v.record(top.complexity, "complexity", COMPLEXITIES, (value, path) => {
      const { model, effort } = modelChoice([])(value, path);
      return { model, effort };
    }),
    prices: v.record(top.prices, "prices", MODELS, (value, path) => {
      const o = v.obj(value, path, ["input", "output"]);
      const usd = (x: unknown, p: string) => v.num(x, p, (n) => n > 0, "a positive number (USD per 1M tokens)");
      return { input: usd(o.input, `${path}.input`), output: usd(o.output, `${path}.output`) };
    }),
    limits: {
      ...(Object.fromEntries(
        LIMITS.map((k) => [k, v.num(limits[k], `limits.${k}`, (n) => Number.isInteger(n) && n >= 0, "a whole number ≥ 0")]),
      ) as Record<(typeof LIMITS)[number], number>),
      budgetWarnAt: v.num(limits.budget_warn_at, "limits.budget_warn_at", (n) => n > 0 && n < 1, "a fraction between 0 and 1"),
    },
  };
  return config;
}

function absolute(v: Validator, value: unknown, path: string, allowHome = false): string {
  const s = v.str(value, path);
  if (s && !s.startsWith("/") && !(allowHome && (s === "~" || s.startsWith("~/")))) {
    v.fail(path, `expected an absolute path${allowHome ? " (or ~/…)" : ""}, got ${JSON.stringify(s)}`);
  }
  return s;
}
