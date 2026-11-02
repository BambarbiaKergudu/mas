import { join } from "node:path";
import type { Sys } from "./sys.js";

// Defaults until config.yaml exists (CONCEPT.md sections 9.3, 12.5, 15).
export const WRAPPER = "/usr/local/bin/safe-claude";
export const PREFLIGHT = "/usr/local/libexec/claude-preflight";
export const KEYCHAIN_SERVICE = "anthropic-api-key";
/** Knowledge base folder, relative to the home folder. */
export const KB_DIR = "Development/mas-knowledge";
export const KB_REMOTE = "https://github.com/BambarbiaKergudu/mas-knowledge.git";
export const MIN_NODE_MAJOR = 24;
export const MIN_GIT = [2, 20] as const;

export interface Ctx {
  sys: Sys;
  /** Root of the mas repo (the folder containing bin/ and orchestrator/). */
  masRoot: string;
}

/** `problem` becomes a failure for required checks and a warning for optional ones. */
export type Status = "ok" | "warn" | "problem";

export interface Outcome {
  status: Status;
  detail: string;
  hint?: string;
}

export interface Check {
  group: string;
  name: string;
  required: boolean;
  run(ctx: Ctx): Promise<Outcome>;
}

export interface Result {
  group: string;
  name: string;
  level: "ok" | "warn" | "fail";
  detail: string;
  hint?: string;
}

const ok = (detail: string): Outcome => ({ status: "ok", detail });
const problem = (detail: string, hint?: string): Outcome => ({ status: "problem", detail, hint });
const warn = (detail: string, hint?: string): Outcome => ({ status: "warn", detail, hint });

/** First "x.y.z"-like version in a string, as numbers. */
export function parseVersion(text: string): number[] | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

export function versionAtLeast(v: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    const a = v[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** Absolute path the wrapper execs, e.g. `exec /Users/me/.local/bin/claude "$@"`. */
export function wrapperTarget(script: string): string | null {
  const m = /^\s*exec\s+(?:"([^"]+)"|(\S+))/m.exec(script);
  return m?.[1] ?? m?.[2] ?? null;
}

/** Token kind from `gh auth status` output; the token itself is masked there. */
export function ghTokenKind(output: string): "fine-grained" | "classic" | "oauth" | "unknown" {
  const m = /Token:\s*(github_pat_|ghp_|gho_)/.exec(output);
  if (!m) return "unknown";
  return m[1] === "github_pat_" ? "fine-grained" : m[1] === "ghp_" ? "classic" : "oauth";
}

export function hasKeyAssignment(shellConfig: string): boolean {
  return /^\s*(export\s+)?ANTHROPIC_API_KEY=/m.test(shellConfig);
}

function tool(
  group: string,
  name: string,
  required: boolean,
  args: string[],
  hint: string,
): Check {
  return {
    group,
    name,
    required,
    async run({ sys }) {
      const r = await sys.exec(name, args);
      if (r.code === 127) return problem("not found", hint);
      const v = parseVersion(r.stdout + r.stderr);
      return ok(v ? v.join(".") : "installed");
    },
  };
}

export const CHECKS: Check[] = [
  {
    group: "Tools",
    name: "node",
    required: true,
    async run({ sys }) {
      const v = parseVersion(sys.nodeVersion);
      if (v && versionAtLeast(v, [MIN_NODE_MAJOR])) return ok(sys.nodeVersion);
      return problem(`${sys.nodeVersion} (need ${MIN_NODE_MAJOR}+)`, "brew upgrade node");
    },
  },
  tool("Tools", "npm", true, ["--version"], "comes with node: brew install node"),
  {
    group: "Tools",
    name: "git",
    required: true,
    async run({ sys }) {
      const r = await sys.exec("git", ["--version"]);
      if (r.code === 127) return problem("not found", "xcode-select --install");
      const v = parseVersion(r.stdout);
      if (v && versionAtLeast(v, MIN_GIT)) return ok(v.join("."));
      return problem(`${r.stdout.trim()} (need ${MIN_GIT.join(".")}+ for worktrees)`, "brew install git");
    },
  },
  tool("Tools", "gitleaks", true, ["version"], "brew install gitleaks"),
  tool("Tools", "osv-scanner", true, ["--version"], "brew install osv-scanner"),
  tool("Tools", "socket", true, ["--version"], "npm install -g socket"),
  tool("Tools", "herdr", false, ["--version"], "see https://herdr.dev (agents then run as plain subprocesses)"),
  tool("Tools", "semgrep", false, ["--version"], "brew install semgrep (only for Security audit)"),
  {
    group: "Tools",
    name: "playwright browsers",
    required: false,
    async run({ sys }) {
      const dir = join(sys.home, "Library/Caches/ms-playwright");
      return (await sys.stat(dir))?.isDirectory
        ? ok(dir)
        : problem("not installed", "npx playwright install chromium");
    },
  },
  {
    group: "Tools",
    name: "notifications",
    required: false,
    async run({ sys }) {
      return (await sys.stat("/usr/bin/osascript"))
        ? ok("osascript available (permission is asked on first notification)")
        : problem("osascript not found");
    },
  },

  {
    group: "Claude & API key",
    name: "wrapper",
    required: true,
    async run({ sys }) {
      const s = await sys.stat(WRAPPER);
      if (!s) return problem(`${WRAPPER} missing`, "CONCEPT.md section 15, step 6");
      if (s.uid !== 0) return problem(`${WRAPPER} not owned by root`, `sudo chown root:wheel ${WRAPPER}`);
      if (s.mode & 0o022) return problem(`${WRAPPER} writable by non-root`, `sudo chmod 755 ${WRAPPER}`);
      if (!(s.mode & 0o001)) return problem(`${WRAPPER} not executable`, `sudo chmod 755 ${WRAPPER}`);
      return ok(`${WRAPPER} (root, ${s.mode.toString(8)})`);
    },
  },
  {
    group: "Claude & API key",
    name: "claude",
    required: true,
    async run({ sys }) {
      const script = await sys.readFile(WRAPPER);
      const target = script ? wrapperTarget(script) : null;
      if (!target) return problem(`no 'exec <path>' line in ${WRAPPER}`, "CONCEPT.md section 15, wrapper");
      const r = await sys.exec(target, ["--version"]);
      if (r.code === 127) return problem(`${target} not found`, "fix the exec path in the wrapper (`which claude`)");
      if (r.code !== 0) return problem(`${target} --version failed`);
      return ok(`${parseVersion(r.stdout)?.join(".") ?? r.stdout.trim()} (${target})`);
    },
  },
  {
    group: "Claude & API key",
    name: "preflight",
    required: true,
    async run({ sys }) {
      const s = await sys.stat(PREFLIGHT);
      if (!s) return problem(`${PREFLIGHT} missing`, "CONCEPT.md section 15, step 4");
      if (s.uid !== 0) return problem(`${PREFLIGHT} not owned by root`, `sudo chown root:wheel ${PREFLIGHT}`);
      if (s.mode & 0o077) return problem(`${PREFLIGHT} readable by non-root (${s.mode.toString(8)})`, `sudo chmod 700 ${PREFLIGHT}`);
      return ok(`${PREFLIGHT} (root, 700)`);
    },
  },
  {
    group: "Claude & API key",
    name: "sudo rule",
    required: true,
    async run({ sys }) {
      // -k: ignore cached sudo credentials, so only the NOPASSWD rule can make this pass.
      const plain = await sys.exec("sudo", ["-n", "-k", PREFLIGHT]);
      if (plain.code !== 0) {
        return /password is required/i.test(plain.stderr)
          ? problem("no NOPASSWD rule for preflight", "CONCEPT.md section 15, step 5")
          : problem("preflight blocked the launch (kill switch or one of your checks)");
      }
      const withArgs = await sys.exec("sudo", ["-n", "-k", PREFLIGHT, "doctor-test"]);
      if (withArgs.code === 0) {
        return problem("rule also allows arguments", `end the sudoers line with ${PREFLIGHT} ""`);
      }
      return ok("preflight runs without password, arguments rejected");
    },
  },
  {
    group: "Claude & API key",
    name: "keychain item",
    required: true,
    async run({ sys }) {
      // Without -w, `security` prints only the item's attributes, never the key.
      const r = await sys.exec("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE]);
      return r.code === 0
        ? ok(`service '${KEYCHAIN_SERVICE}'`)
        : problem(`no Keychain item '${KEYCHAIN_SERVICE}'`, "CONCEPT.md section 15, step 2");
    },
  },
  {
    group: "Claude & API key",
    name: "apiKeyHelper",
    required: true,
    async run({ sys }) {
      const file = join(sys.home, ".claude/settings.json");
      const text = await sys.readFile(file);
      if (text === null) return problem(`${file} missing`, "CONCEPT.md section 15, step 8");
      let helper: unknown;
      try {
        helper = (JSON.parse(text) as { apiKeyHelper?: unknown }).apiKeyHelper;
      } catch {
        return problem(`${file} is not valid JSON`);
      }
      if (typeof helper === "string" && helper.includes(KEYCHAIN_SERVICE)) return ok("reads the key from Keychain");
      return problem("apiKeyHelper not set to the Keychain item", "CONCEPT.md section 15, step 8");
    },
  },
  {
    group: "Claude & API key",
    name: "no key in env",
    required: true,
    async run({ sys }) {
      if (sys.env.ANTHROPIC_API_KEY) return problem("ANTHROPIC_API_KEY is set in this shell", "remove it and open a new terminal");
      const zshrc = await sys.readFile(join(sys.home, ".zshrc"));
      if (zshrc && hasKeyAssignment(zshrc)) return problem("~/.zshrc assigns ANTHROPIC_API_KEY", "delete that line");
      return ok("not in environment or ~/.zshrc");
    },
  },

  {
    group: "GitHub",
    name: "gh auth",
    required: true,
    async run({ sys }) {
      const r = await sys.exec("gh", ["auth", "status"]);
      if (r.code === 127) return problem("gh not found", "brew install gh");
      if (r.code !== 0) return problem("not logged in", "gh auth login --with-token (fine-grained token)");
      const kind = ghTokenKind(r.stdout + r.stderr);
      if (kind === "fine-grained") return ok("fine-grained token");
      return warn(`${kind} token — broader than needed`, "replace with a fine-grained token (CONCEPT.md section 15, step 12)");
    },
  },

  {
    group: "mas",
    name: "knowledge base",
    required: false,
    async run({ sys }) {
      const dir = join(sys.home, KB_DIR);
      if (!(await sys.stat(join(dir, ".git")))?.isDirectory) return problem(`${dir} missing`, "mas install");
      const remote = await sys.exec("git", ["-C", dir, "remote", "get-url", "origin"]);
      if (remote.code !== 0) return problem("no GitHub remote", `git -C ${dir} remote add origin ${KB_REMOTE}`);
      // Compares with the last known GitHub state; no network access.
      const status = await sys.exec("git", ["-C", dir, "status", "--porcelain", "--branch"]);
      const ahead = /\[ahead (\d+)/.exec(status.stdout)?.[1];
      if (ahead) return problem(`${ahead} commit(s) not pushed`, `git -C ${dir} push`);
      if (!/^## \S+\.\.\.\S+/m.test(status.stdout)) return problem("branch not pushed yet", `git -C ${dir} push -u origin main`);
      return ok(`${dir} → ${remote.stdout.trim()}`);
    },
  },
  {
    group: "mas",
    name: "mas on PATH",
    required: false,
    async run({ sys, masRoot }) {
      const bin = join(sys.home, ".local/bin");
      if (!(sys.env.PATH ?? "").split(":").includes(bin)) {
        return problem(`${bin} not in PATH`, `add to ~/.zshrc: export PATH="$HOME/.local/bin:$PATH"`);
      }
      const linked = await sys.realpath(join(bin, "mas"));
      const expected = await sys.realpath(join(masRoot, "bin/mas"));
      if (!linked) return problem(`${bin}/mas missing`, "mas install");
      if (linked !== expected) return problem(`${bin}/mas points to ${linked}`, "mas install");
      return ok(`${bin}/mas → ${expected}`);
    },
  },
];

export async function runChecks(ctx: Ctx, checks: Check[] = CHECKS): Promise<Result[]> {
  return Promise.all(
    checks.map(async (c) => {
      let o: Outcome;
      try {
        o = await c.run(ctx);
      } catch (e) {
        o = problem(`check crashed: ${(e as Error).message}`);
      }
      const level = o.status === "ok" ? "ok" : o.status === "warn" || !c.required ? "warn" : "fail";
      return { group: c.group, name: c.name, level, detail: o.detail, hint: o.hint };
    }),
  );
}

const ICON = { ok: "✓", warn: "!", fail: "✗" } as const;

export function formatResults(results: Result[]): string {
  const width = Math.max(...results.map((r) => r.name.length));
  const lines: string[] = [];
  let group = "";
  for (const r of results) {
    if (r.group !== group) {
      group = r.group;
      if (lines.length) lines.push("");
      lines.push(group);
    }
    const hint = r.hint ? `  → ${r.hint}` : "";
    lines.push(`  ${ICON[r.level]} ${r.name.padEnd(width)}  ${r.detail}${hint}`);
  }
  const fails = results.filter((r) => r.level === "fail").length;
  const warns = results.filter((r) => r.level === "warn").length;
  lines.push("", fails || warns ? `${fails} failed, ${warns} warning(s)` : "All checks passed");
  return lines.join("\n");
}
