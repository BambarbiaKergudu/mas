import { join } from "node:path";
import { YAMLParseError, parse } from "yaml";
import type { Sys } from "./sys.js";

// Loads and validates ~/Development/mas/config.yaml (CONCEPT.md section 9.3).
// Validation is strict: unknown keys are errors, so a typo never silently falls back to a default.

export const CONFIG_FILE = "config.yaml";
export const CONFIG_VERSION = 1;

/** fable-5.1 is unused in config.yaml; it is meant for per-project overrides (CONCEPT.md sections 9.1, 9.4). */
export const MODELS = ["opus-5.5", "sonnet-5.5", "fable-5.1"] as const;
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
  limits: Record<(typeof LIMITS)[number], number> & { budgetWarnAt: number };
}

export class ConfigError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`${file} is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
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
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    const where = e instanceof YAMLParseError && e.linePos ? `line ${e.linePos[0].line}: ` : "";
    const msg = (e as Error).message.split("\n")[0] ?? "";
    throw new ConfigError(file, [`${where}${msg}`]);
  }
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

// ---------------------------------------------------------------------------------------------

type Obj = Record<string, unknown>;

/**
 * Collects problems with their YAML path; readers return a placeholder so checking continues.
 * Once a path has failed, problems inside it are follow-ups and are not reported again.
 */
class Validator {
  problems: string[] = [];
  private failed = new Set<string>();

  fail(path: string, msg: string, at = path): void {
    for (let p = at; p; p = parent(p)) if (this.failed.has(p)) return;
    this.failed.add(at);
    this.problems.push(path ? `${path}: ${msg}` : msg);
  }

  /** A mapping with exactly `required` keys plus any of `optional`. */
  obj(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Obj {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      this.fail(path, `expected a mapping, got ${describe(value)}`);
      return {};
    }
    const o = value as Obj;
    for (const k of required) if (!(k in o)) this.fail(path, `missing '${k}'`, join2(path, k));
    for (const k of Object.keys(o)) {
      if (!required.includes(k) && !optional.includes(k)) this.fail(join2(path, k), "unknown key");
    }
    return o;
  }

  str(value: unknown, path: string): string {
    if (typeof value === "string" && value.trim()) return value;
    this.fail(path, `expected a non-empty string, got ${describe(value)}`);
    return "";
  }

  oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
    if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
    this.fail(path, `expected one of ${allowed.join(", ")}, got ${describe(value)}`);
    return allowed[0] as T;
  }

  bool(value: unknown, path: string, fallback = false): boolean {
    if (value === undefined) return fallback;
    if (typeof value === "boolean") return value;
    this.fail(path, `expected true or false, got ${describe(value)}`);
    return fallback;
  }

  num(value: unknown, path: string, check: (n: number) => boolean, what: string): number {
    if (typeof value === "number" && Number.isFinite(value) && check(value)) return value;
    this.fail(path, `expected ${what}, got ${describe(value)}`);
    return 0;
  }

  list<T>(value: unknown, path: string, item: (v: unknown, path: string) => T): T[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      this.fail(path, `expected a list, got ${describe(value)}`);
      return [];
    }
    const items = value.map((v, i) => item(v, `${path}[${i}]`));
    const seen = new Set<unknown>();
    value.forEach((v, i) => {
      if (seen.has(v)) this.fail(`${path}[${i}]`, `duplicate ${describe(v)}`);
      seen.add(v);
    });
    return items;
  }

  /** A mapping keyed by exactly the names in `keys`. */
  record<K extends string, T>(value: unknown, path: string, keys: readonly K[], item: (v: unknown, path: string) => T) {
    const o = this.obj(value, path, keys);
    return Object.fromEntries(keys.map((k) => [k, item(o[k], join2(path, k))])) as Record<K, T>;
  }
}

/** "a.b[2]" → "a.b", "a.b" → "a", "a" → "". */
function parent(path: string): string {
  return path.replace(/(\.[^.[]+|\[\d+\])$|^[^.[]+$/, "");
}

function join2(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

function describe(v: unknown): string {
  if (v === undefined) return "nothing";
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (typeof v === "object") return "a mapping";
  return JSON.stringify(v);
}

function readConfig(v: Validator, raw: unknown, home: string): Config {
  const top = v.obj(raw, "", [
    "version", "claude", "knowledge_base", "defaults", "roles", "write_paths", "phases", "complexity", "limits",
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
      const o = v.obj(value, path, ["owner"], ["contributors", "mandatory", "interactive", "parallel", "skills", "approval"]);
      const owner = Array.isArray(o.owner)
        ? v.list(o.owner, `${path}.owner`, role)
        : v.oneOf(o.owner, `${path}.owner`, [...ROLES, ...NON_ROLE_OWNERS]);
      if (Array.isArray(owner) && owner.length === 0) v.fail(`${path}.owner`, "empty list");
      const parallel = v.bool(o.parallel, `${path}.parallel`);
      if (parallel && !(Array.isArray(owner) && owner.length !== 1)) {
        v.fail(`${path}.parallel`, "needs a list of two or more owners");
      }
      return {
        owner,
        contributors: v.list(o.contributors, `${path}.contributors`, role),
        mandatory: v.bool(o.mandatory, `${path}.mandatory`),
        interactive: v.bool(o.interactive, `${path}.interactive`),
        parallel,
        skills: v.list(o.skills, `${path}.skills`, name),
        approval: o.approval === undefined ? "never" : v.oneOf(o.approval, `${path}.approval`, ["never", "always"] as const),
      };
    }),
    complexity: v.record(top.complexity, "complexity", COMPLEXITIES, (value, path) => {
      const { model, effort } = modelChoice([])(value, path);
      return { model, effort };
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
