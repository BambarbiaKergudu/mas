import { join, relative } from "node:path";
import type { Ctx } from "./doctor.js";
import type { Io } from "./install.js";
import { GITHUB_REPO, PROJECT_FILE, PROJECT_VERSION, TRACKS, parseProject, type Project, type Track } from "./project.js";
import type { Sys } from "./sys.js";

// `mas init`: creates <project>/.agents/project.yaml (CONCEPT.md section 14.2).

/** Asks one question; null when input ended (Ctrl-D / Ctrl-C). */
export type Ask = (question: string) => Promise<string | null>;

export interface InitOptions {
  /** Accept every detected default without asking. */
  yes: boolean;
}

export const GITIGNORE_LINES = [".agents/**/.staging/", ".agents/**/runs/"];

const FE_DIRS = ["client", "frontend", "web", "apps/web"];
const BE_DIRS = ["server", "backend", "api", "apps/api"];
const TEST_DIRS = ["tests", "test", "e2e"];
const TEST_FILES = "**/*.test.*";

/** Values found in the repo, offered as defaults. */
export interface Detected {
  baseBranch?: string;
  checks?: string;
  tests: string[];
  tracks: Record<Track, string[]>;
  repo?: string;
}

/** Owner/name from a GitHub remote URL (https or ssh). */
export function githubRepoFromUrl(url: string): string | undefined {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m?.[1];
}

export async function detect(sys: Sys, root: string): Promise<Detected> {
  const git = (...args: string[]) => sys.exec("git", ["-C", root, ...args]);
  const dirs = async (names: string[]) => {
    const found: string[] = [];
    for (const d of names) if ((await sys.stat(join(root, d)))?.isDirectory) found.push(`${d}/**`);
    return found;
  };

  const originHead = await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  const current = await git("branch", "--show-current");
  const baseBranch =
    (originHead.code === 0 && originHead.stdout.trim().replace(/^origin\//, "")) ||
    (current.code === 0 && current.stdout.trim()) ||
    undefined;

  const remote = await git("remote", "get-url", "origin");
  return {
    baseBranch,
    checks: await detectChecks(sys, root),
    tests: [...(await dirs(TEST_DIRS)), TEST_FILES],
    tracks: { fe: await dirs(FE_DIRS), be: await dirs(BE_DIRS) },
    repo: remote.code === 0 ? githubRepoFromUrl(remote.stdout) : undefined,
  };
}

/** `<pm> run verify` when package.json has a verify script (CONCEPT.md section 7.9). */
async function detectChecks(sys: Sys, root: string): Promise<string | undefined> {
  const text = await sys.readFile(join(root, "package.json"));
  if (!text) return undefined;
  try {
    const scripts = (JSON.parse(text) as { scripts?: Record<string, unknown> }).scripts;
    if (typeof scripts?.verify !== "string") return undefined;
  } catch {
    return undefined;
  }
  if (await sys.exists(join(root, "pnpm-lock.yaml"))) return "pnpm run verify";
  if (await sys.exists(join(root, "yarn.lock"))) return "yarn verify";
  if ((await sys.exists(join(root, "bun.lock"))) || (await sys.exists(join(root, "bun.lockb")))) return "bun run verify";
  return "npm run verify";
}

type Parsed<T> = { value: T } | { error: string };

interface Question<T> {
  label: string;
  /** Shown in [brackets] and used for an empty answer. */
  fallback?: string;
  parse(answer: string): Parsed<T>;
}

const globs = (allowNone: boolean) => (answer: string): Parsed<string[]> => {
  if (allowNone && answer === "-") return { value: [] };
  const list = [...new Set(answer.split(",").map((s) => s.trim()).filter(Boolean))];
  return list.length ? { value: list } : { error: allowNone ? "enter globs or - for none" : "enter at least one glob" };
};

/** Renders project.yaml with comments; strings as JSON, which is valid YAML. */
export function renderProject(p: Project): string {
  const s = (x: string) => JSON.stringify(x);
  const list = (xs: string[]) => `[${xs.map(s).join(", ")}]`;
  const tracks = TRACKS.filter((t) => p.tracks[t]).map((t) => `  ${t}: ${list(p.tracks[t] ?? [])}`);
  return `# mas project settings (CONCEPT.md section 9.4). Written by \`mas init\`; edit freely.
# Global defaults live in ~/Development/mas/config.yaml; values here win.

version: ${p.version}
base_branch: ${s(p.baseBranch)}
checks: ${s(p.checks)}  # the same command GitHub CI runs
tests: ${list(p.tests)}  # QA's {tests} folders
tracks:  # defaults; plan.md can refine them per feature
${tracks.join("\n")}
github: { repo: ${s(p.github.repo)} }
budget_usd: ${p.budgetUsd}  # default per feature; mas new --budget overrides

# Optional:
# pause_after: [planning]          # pause for your approval after these phases
# mcp_extra: {}                    # project-specific MCP servers (secrets only as \${VAR})
# roles:                           # model / effort overrides
#   architect: { model: fable-5.1 }
`;
}

export async function init(ctx: Ctx, io: Io, ask: Ask | undefined, opts: InitOptions): Promise<number> {
  const { sys, masRoot, config } = ctx;

  const top = await sys.exec("git", ["-C", sys.cwd, "rev-parse", "--show-toplevel"]);
  if (top.code !== 0) {
    io.err("mas init: not inside a git repository. Run it in your project (git init first if it's new).");
    return 1;
  }
  const root = top.stdout.trim();
  const realRoot = (await sys.realpath(root)) ?? root;
  for (const reserved of [masRoot, config.knowledgeBase.path]) {
    const r = (await sys.realpath(reserved)) ?? reserved;
    if (realRoot === r || realRoot.startsWith(`${r}/`) || r.startsWith(`${realRoot}/`)) {
      io.err(`mas init: ${root} overlaps ${reserved}. Projects live outside mas and its knowledge base.`);
      return 1;
    }
  }
  const file = join(root, PROJECT_FILE);
  if (await sys.exists(file)) {
    io.err(`mas init: ${file} already exists. Edit it by hand; mas init never overwrites it.`);
    return 1;
  }
  if (!opts.yes && !ask) {
    io.err("mas init: needs a terminal to ask questions. Use --yes to accept the detected values.");
    return 1;
  }

  const d = await detect(sys, root);
  io.out(`mas init — ${root}`);

  /** Asks (or, with --yes, takes the default); null = cancelled or no usable value. */
  async function get<T>(q: Question<T>): Promise<T | null> {
    if (opts.yes) {
      const r = q.fallback === undefined ? { error: "nothing detected" } : q.parse(q.fallback);
      if ("value" in r) return r.value;
      io.err(`mas init: ${q.label}: ${r.error}. Run without --yes to enter it.`);
      return null;
    }
    for (;;) {
      const answer = await ask!(`${q.label}${q.fallback === undefined ? "" : ` [${q.fallback}]`}: `);
      if (answer === null) {
        io.err("\nmas init: cancelled, nothing written.");
        return null;
      }
      const r = q.parse(answer.trim() || q.fallback || "");
      if ("value" in r) return r.value;
      io.out(`  ${r.error}`);
    }
  }

  const baseBranch = await get<string>({
    label: "Base branch",
    fallback: d.baseBranch ?? "main",
    parse: (a) => (/^[^\s~^:?*[\\]+$/.test(a) ? { value: a } : { error: "enter a branch name" }),
  });
  if (baseBranch === null) return 1;
  const checks = await get<string>({
    label: "Checks command (the one GitHub CI runs)",
    fallback: d.checks,
    parse: (a) => (a ? { value: a } : { error: "enter a command, e.g. npm run verify" }),
  });
  if (checks === null) return 1;
  const tests = await get({ label: "Test folders (comma-separated globs)", fallback: d.tests.join(", "), parse: globs(false) });
  if (tests === null) return 1;

  const tracks: Project["tracks"] = {};
  for (;;) {
    for (const t of TRACKS) {
      const found = d.tracks[t];
      const value = await get({
        label: `${t.toUpperCase()} track folders (globs, - for none)`,
        fallback: found.length ? found.join(", ") : "-",
        parse: globs(true),
      });
      if (value === null) return 1;
      if (value.length) tracks[t] = value;
      else delete tracks[t];
    }
    if (Object.keys(tracks).length) break;
    if (opts.yes) {
      io.err("mas init: no FE or BE folders found. Run without --yes to enter them.");
      return 1;
    }
    io.out("  at least one track needs folders");
  }

  const repo = await get<string>({
    label: "GitHub repo (owner/name)",
    fallback: d.repo,
    parse: (a) => (GITHUB_REPO.test(a) ? { value: a } : { error: "enter owner/name, e.g. me/shop" }),
  });
  if (repo === null) return 1;
  const budgetUsd = await get({
    label: "Default budget per feature, USD",
    fallback: String(config.defaults.budgetUsd),
    parse: (a) => {
      const n = Number(a.replace(/^\$/, ""));
      return Number.isFinite(n) && n > 0 ? { value: n } : { error: "enter a positive number" };
    },
  });
  if (budgetUsd === null) return 1;

  const project: Project = {
    version: PROJECT_VERSION, baseBranch, checks, tests, tracks, github: { repo }, budgetUsd, mcpExtra: {}, roles: {},
  };
  const text = renderProject(project);
  parseProject(text, file); // what we write must load; a failure here is a mas bug
  await sys.mkdir(join(root, ".agents"));
  await sys.writeFile(file, text);
  io.out(`\n  ✓ wrote ${PROJECT_FILE}`);

  const added = await ignoreRunFolders(sys, root);
  io.out(added.length ? `  ✓ .gitignore: added ${added.join(", ")}` : "  ✓ .gitignore already ignores runs/ and .staging/");

  const ci = await ciMismatch(sys, root, checks);
  if (ci) io.out(`  ! ${ci}`);

  io.out(`\nDone. Review and commit ${PROJECT_FILE} and .gitignore.`);
  return 0;
}

/** Adds the missing run-folder lines to <root>/.gitignore; returns what was added. */
async function ignoreRunFolders(sys: Sys, root: string): Promise<string[]> {
  const path = join(root, ".gitignore");
  const current = (await sys.readFile(path)) ?? "";
  const have = new Set(current.split("\n").map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !have.has(l));
  if (!missing.length) return [];
  const sep = current && !current.endsWith("\n") ? "\n" : "";
  const gap = current.trim() ? "\n" : "";
  await sys.writeFile(path, `${current}${sep}${gap}# mas: agent run logs and unvalidated outputs\n${missing.join("\n")}\n`);
  return missing;
}

/** A warning when GitHub CI doesn't visibly run `checks` (CONCEPT.md section 7.9), else null. */
export async function ciMismatch(sys: Sys, root: string, checks: string): Promise<string | null> {
  const dir = join(root, ".github/workflows");
  const names = ((await sys.readdir(dir)) ?? []).filter((n) => /\.ya?ml$/.test(n));
  if (!names.length) {
    return `no GitHub CI workflow in ${relative(root, dir)}/. Add one that runs \`${checks}\`, so CI and mas agree.`;
  }
  for (const n of names) if ((await sys.readFile(join(dir, n)))?.includes(checks)) return null;
  return `GitHub CI (${names.join(", ")}) doesn't run \`${checks}\`. Use the same command in both, or CI may fail after mas passes.`;
}
