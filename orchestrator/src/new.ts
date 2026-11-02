import { join } from "node:path";
import { PHASES, type Config, type Phase } from "./config.js";
import type { Ctx } from "./doctor.js";
import type { Io } from "./install.js";
import { TRACKS, applyProject, gitRoot, loadProject, type Track } from "./project.js";
import { asker, commaList, type Ask, type Parsed } from "./prompt.js";
import { FEATURES_DIR, featureDir, renderState, type State } from "./state.js";
import type { Sys } from "./sys.js";
import { ConfigError } from "./validate.js";

// `mas new <feature>`: creates a feature (CONCEPT.md section 14.3).
// Starting Intake needs the phase runner, which doesn't exist yet: the feature is left
// `stopped` at Intake, which is what `mas continue` resumes.

export interface NewOptions {
  name: string;
  /** Comma-separated optional phases; mandatory ones are always on. */
  phases?: string;
  tracks?: string;
  budget?: string;
  request?: string;
  /** --default: take defaults for everything not given as a flag. */
  useDefaults: boolean;
}

export const DEFAULT_OPTIONAL = ["testing", "reviewing"] as const;

/** "Password Reset" → "password-reset"; null when nothing usable is left. */
export function slugify(name: string): string | null {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return slug || null;
}

export function optionalPhases(config: Config): Phase[] {
  return PHASES.filter((p) => !config.phases[p].mandatory);
}

/** Parses a phase list like "design, security-audit"; mandatory phases are accepted and ignored. */
export function parsePhases(config: Config, answer: string): Parsed<Phase[]> {
  if (answer === "-") return { value: [] };
  const picked: Phase[] = [];
  for (const raw of commaList(answer)) {
    const name = raw.replace(/-/g, "_");
    if (!(PHASES as readonly string[]).includes(name)) {
      return { error: `unknown phase '${raw}' (optional: ${optionalPhases(config).join(", ")})` };
    }
    if (!config.phases[name as Phase].mandatory) picked.push(name as Phase);
  }
  return { value: picked };
}

/** Consequences of the picked phases (CONCEPT.md section 4.1). */
export function phaseWarnings(phases: readonly Phase[], tracks: readonly Track[]): string[] {
  const has = (p: Phase) => phases.includes(p);
  const w: string[] = [];
  if (!has("testing") && !has("reviewing")) {
    w.push("No Testing or Reviewing: only the developers' unit tests verify the code.");
  } else if (!has("testing")) {
    w.push("No Testing: QA writes no acceptance/e2e tests and adds no test cases to the plan.");
  } else if (!has("reviewing")) {
    w.push("No Reviewing: nobody reviews the code before Acceptance.");
  }
  if (!has("security_audit")) {
    w.push("No Security audit: no security requirements in the plan; new dependencies are only scanned and listed for you at Acceptance.");
  }
  if (!has("design") && tracks.includes("fe")) w.push("No Design: FE builds the UI from the requirements alone.");
  if (has("deploy")) w.push("Deploy is not designed yet (CONCEPT.md section 19); the feature will stop there.");
  return w;
}

/** Next 4-digit feature number, past every feature folder and feat/ branch (local or origin). */
export async function nextFeatureId(sys: Sys, root: string, base: string): Promise<string> {
  const git = (...args: string[]) => sys.exec("git", ["-C", root, ...args]);
  const names = [
    ...((await sys.readdir(join(root, FEATURES_DIR))) ?? []),
    ...(await git("ls-tree", "--name-only", `${base}:${FEATURES_DIR}`)).stdout.split("\n"),
    ...(await git("for-each-ref", "--format=%(refname:lstrip=-1)", "refs/heads/feat/", "refs/remotes/origin/feat/"))
      .stdout.split("\n"),
  ];
  const max = Math.max(0, ...names.map((n) => Number(/^(\d{4})-/.exec(n.trim())?.[1] ?? 0)));
  return String(max + 1).padStart(4, "0");
}

export function renderRequest(name: string, request: string): string {
  return `# Request: ${name}

<!-- Written by \`mas new\`. Intake turns this into brief.md; Clarify into requirements.md. -->

${request.trim()}
`;
}

export async function newFeature(ctx: Ctx, io: Io, ask: Ask | undefined, opts: NewOptions): Promise<number> {
  const { sys, masRoot } = ctx;
  const fail = (msg: string) => {
    io.err(`mas new: ${msg}`);
    return 1;
  };

  const name = slugify(opts.name);
  if (!name) return fail(`'${opts.name}' has no letters or digits to name the feature with.`);
  const root = await gitRoot(sys);
  if (!root) return fail("not inside a git repository. Run it in your project.");
  let project;
  try {
    project = await loadProject(sys, root);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return fail(e.message);
  }
  if (!project) return fail(`${root} has no .agents/project.yaml. Run mas init first.`);
  const config = applyProject(ctx.config, project);

  const missing = (["request", "phases", "tracks", "budget"] as const).filter((k) => opts[k] === undefined);
  if (!opts.useDefaults && !ask && missing.length) {
    return fail(`needs a terminal to ask questions. Pass ${missing.map((k) => `--${k}`).join(", ")}, or --default for defaults.`);
  }
  if (opts.useDefaults && opts.request === undefined) return fail("--default needs --request \"what the feature should do\".");

  const git = (...args: string[]) => sys.exec("git", ["-C", root, ...args]);
  const dirty = (await git("status", "--porcelain")).stdout.trimEnd();
  if (dirty) {
    const lines = dirty.split("\n");
    return fail(`the working tree is not clean:\n${lines.slice(0, 5).map((l) => `    ${l}`).join("\n")}${lines.length > 5 ? "\n    …" : ""}\n  Commit or stash first.`);
  }
  const base = project.baseBranch;
  if ((await git("rev-parse", "--verify", "--quiet", `refs/heads/${base}`)).code !== 0) {
    return fail(`base branch '${base}' doesn't exist locally (base_branch in .agents/project.yaml).`);
  }

  io.out(`mas new — ${name}`);
  const get = asker(io, ask, opts.useDefaults, "mas new", "--default");
  /** A flag value goes through the same parser as an answer; a bad flag stops. */
  async function value<T>(flag: string | undefined, label: string, fallback: string | undefined, parse: (a: string) => Parsed<T>): Promise<T | null> {
    if (flag === undefined) return get({ label, fallback, parse });
    const r = parse(flag.trim());
    if ("value" in r) return r.value;
    io.err(`mas new: ${label}: ${r.error}`);
    return null;
  }

  const request = await value<string>(opts.request, "What should it do? (a sentence or two; Clarify refines it)", undefined, (a) =>
    a ? { value: a } : { error: "describe the feature" },
  );
  if (request === null) return 1;

  const optional = optionalPhases(config);
  const picked = await value(opts.phases, `Optional phases (${optional.join(", ")}; - for none)`, DEFAULT_OPTIONAL.join(", "), (a) =>
    parsePhases(config, a),
  );
  if (picked === null) return 1;

  const available = TRACKS.filter((t) => project.tracks[t]);
  const tracks = await value(
    opts.tracks ?? (available.length === 1 ? available[0] : undefined),
    `Tracks (${available.join(", ")})`,
    available.join(", "),
    (a): Parsed<Track[]> => {
      const list = commaList(a);
      const bad = list.find((t) => !(available as string[]).includes(t));
      if (bad) return { error: `'${bad}' is not a track of this project (${available.join(", ")})` };
      return list.length ? { value: TRACKS.filter((t) => list.includes(t)) } : { error: "pick at least one track" };
    },
  );
  if (tracks === null) return 1;

  const budget = await value<number>(opts.budget, "Budget, USD", String(config.defaults.budgetUsd), (a) => {
    const n = Number(a.replace(/^\$/, ""));
    return Number.isFinite(n) && n > 0 ? { value: n } : { error: "enter a positive number" };
  });
  if (budget === null) return 1;

  const phases = PHASES.filter((p) => config.phases[p].mandatory || picked.includes(p));
  for (const w of phaseWarnings(phases, tracks)) io.out(`  ! ${w}`);

  const id = await nextFeatureId(sys, root, base);
  const feature = `${id}-${name}`;
  const branch = `feat/${feature}`;
  const version = await sys.exec("git", ["-C", masRoot, "describe", "--always", "--dirty", "--abbrev=7"]);
  const state: State = {
    feature,
    mas_version: version.code === 0 ? version.stdout.trim() : "unknown",
    created: `${new Date(sys.now()).toISOString().slice(0, 16)}Z`, // UTC
    base_branch: base,
    branch,
    mode: "auto",
    phases,
    skipped: PHASES.filter((p) => !phases.includes(p)),
    tracks,
    current: phases[0] ?? "intake",
    status: "stopped",
    counters: { major_retries: 0, minor_rounds: 0 },
    phase_counters: { format_fixes: 0, blockers: 0, refusals: 0 },
    rejections: { requirements: 0, design_plan: 0, acceptance: 0 },
    budget_usd: budget,
    spent_usd: 0,
    history: [],
  };

  const previous = (await git("branch", "--show-current")).stdout.trim();
  const switched = await git("switch", "-q", "-c", branch, base);
  if (switched.code !== 0) return fail(`git switch -c ${branch} failed:\n    ${switched.stderr.trim()}`);

  const dir = featureDir(root, feature);
  await sys.mkdir(dir);
  await sys.writeFile(join(dir, "state.yaml"), renderState(state));
  await sys.writeFile(join(dir, "request.md"), renderRequest(name, request));
  const rel = `${FEATURES_DIR}/${feature}`;
  for (const args of [["add", "--", rel], ["commit", "-q", "-m", `mas: start ${feature}`, "--", rel]]) {
    const r = await git(...args);
    if (r.code === 0) continue;
    // Undo everything, so the project looks as before.
    await git("reset", "-q", "--", rel);
    await sys.remove(dir);
    await git("switch", "-q", previous || base);
    await git("branch", "-q", "-D", branch);
    return fail(`git ${args[0]} failed, nothing was kept:\n${(r.stderr || r.stdout).trimEnd().split("\n").map((l) => `    ${l}`).join("\n")}`);
  }

  io.out(`\n  ✓ ${feature} on branch ${branch} (from ${base})`);
  io.out(`  ✓ ${rel}/ (state.yaml, request.md), committed`);
  io.out(`    phases: ${phases.join(", ")} · tracks: ${tracks.join(", ")} · budget: $${budget}`);
  io.out("\nRunning phases isn't built yet. Once it is, `mas continue` starts Intake.");
  return 0;
}
