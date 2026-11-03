import { dirname, join } from "node:path";
import { MissingInstructions, assemblePrompt } from "./assemble.js";
import type { Config, Phase } from "./config.js";
import type { Ctx } from "./doctor.js";
import type { Io } from "./install.js";
import { PHASE_SPECS, allOutputs, nextPhase, participatingRoles, validateOutputs, type PhaseSpec } from "./phases.js";
import { applyProject, gitRoot, loadProject } from "./project.js";
import { DOCUMENT_TOOLS, runClaude, type Outcome } from "./runner.js";
import { FEATURES_DIR, featureDir, loadState, renderState, type State } from "./state.js";
import type { Sys } from "./sys.js";
import { ConfigError } from "./validate.js";

// `mas continue [feature]`: runs the feature's phases from `current` (CONCEPT.md sections 7.3–7.5, 7.10).

export interface ContinueOptions {
  feature?: string;
}

/** Why the loop stopped; becomes the state's status and the commit message. */
interface Stop {
  status: State["status"];
  reason: string;
  /** Exit code of mas continue. */
  code: number;
}

export async function continueFeature(ctx: Ctx, io: Io, opts: ContinueOptions): Promise<number> {
  const { sys, masRoot } = ctx;
  const fail = (msg: string) => {
    io.err(`mas continue: ${msg}`);
    return 1;
  };

  const root = await gitRoot(sys);
  if (!root) return fail("not inside a git repository. Run it in your project.");
  let project;
  try {
    project = await loadProject(sys, root);
  } catch (e) {
    if (e instanceof ConfigError) return fail(e.message);
    throw e;
  }
  if (!project) return fail(`${root} has no .agents/project.yaml. Run mas init first.`);
  const config = applyProject(ctx.config, project);
  const git = (...args: string[]) => sys.exec("git", ["-C", root, ...args]);

  const branchNow = (await git("branch", "--show-current")).stdout.trim();
  const feature = opts.feature ?? /^feat\/(.+)$/.exec(branchNow)?.[1];
  if (!feature) return fail("not on a feature branch (feat/…). Name the feature: mas continue <feature>.");
  const dirty = async () => (await git("status", "--porcelain")).stdout.trimEnd();
  if (branchNow !== `feat/${feature}`) {
    if (await dirty()) return fail(`the working tree is not clean; can't switch to feat/${feature}. Commit or stash first.`);
    const sw = await git("switch", "-q", `feat/${feature}`);
    if (sw.code !== 0) return fail(`no branch feat/${feature}:\n    ${sw.stderr.trim()}`);
    io.out(`Switched to feat/${feature}`);
  }

  let state: State | null;
  try {
    state = await loadState(sys, root, feature);
  } catch (e) {
    if (e instanceof ConfigError) return fail(e.message);
    throw e;
  }
  if (!state) return fail(`${FEATURES_DIR}/${feature}/state.yaml not found.`);
  if (state.status === "done") {
    io.out(`${feature} is done.`);
    return 0;
  }
  if (state.status === "waiting_approval" || state.status === "waiting_answer") {
    return fail(`${feature} is waiting for you (${state.status}); mas approve / mas answer are not built yet.`);
  }

  const dir = featureDir(root, feature);
  const lock = join(dir, "runs/.lock");
  const holder = Number((await sys.readFile(lock))?.trim());
  if (holder && holder !== sys.pid && sys.isRunning(holder)) return fail(`another mas (pid ${holder}) is running ${feature}.`);
  await sys.mkdir(dirname(lock));
  await sys.writeFile(lock, `${sys.pid}\n`);

  try {
    const version = await sys.exec("git", ["-C", masRoot, "describe", "--always", "--dirty", "--abbrev=7"]);
    if (version.code === 0 && version.stdout.trim() !== state.mas_version) {
      io.out(`! mas changed since this feature started (${state.mas_version} → ${version.stdout.trim()}).`);
    }
    const run = new FeatureRun(sys, io, masRoot, root, config, state, dirty);
    const stop = await run.loop();
    state.status = stop.status;
    const saved = await run.save(stop.reason);
    io.out(`\n${stop.code === 0 && stop.status !== "done" ? "⏸" : stop.status === "done" ? "✓" : "✗"} ${stop.reason}`);
    if (!saved) return 1;
    return stop.code;
  } finally {
    await sys.remove(lock);
  }
}

/** The phase loop for one feature; only this writes state.yaml. */
class FeatureRun {
  private readonly dir: string;
  private readonly rel: string;
  private warnedBudget = false;
  /** costs.log lines not yet written; written with state.yaml, so nothing of mas's is dirty during a run. */
  private costLines: string[] = [];

  constructor(
    private readonly sys: Sys,
    private readonly io: Io,
    private readonly masRoot: string,
    private readonly root: string,
    private readonly config: Config,
    private readonly state: State,
    private readonly dirty: () => Promise<string>,
  ) {
    this.dir = featureDir(root, state.feature);
    this.rel = `${FEATURES_DIR}/${state.feature}`;
  }

  private git(...args: string[]) {
    return this.sys.exec("git", ["-C", this.root, ...args]);
  }

  private at(): string {
    return `${new Date(this.sys.now()).toISOString().slice(0, 16)}Z`;
  }

  async loop(): Promise<Stop> {
    for (;;) {
      const phase = this.state.current;
      const spec = PHASE_SPECS[phase];
      if (!spec) {
        return { status: "stopped", reason: `${phase} can't run yet (not built). The feature waits there.`, code: 0 };
      }
      const changes = await this.dirty();
      if (changes) {
        return { status: "stopped", reason: `the working tree is not clean before ${phase}:\n${indent(changes)}\nCommit or stash, then mas continue.`, code: 1 };
      }
      this.io.out(`\n▶ ${phase} (${spec.role})`);
      const stop = await this.runPhase(phase, spec);
      if (stop) return stop;

      const next = nextPhase(this.state.phases, phase);
      this.state.phase_counters = { format_fixes: 0, blockers: 0, refusals: 0 };
      if (!next) {
        this.state.status = "done";
        return { status: "done", reason: `${this.state.feature} is done.`, code: 0 };
      }
      this.state.current = next;
      if (!(await this.save(`${phase} done`))) return { status: "stopped", reason: "could not commit", code: 1 };
      if (this.config.defaults.pauseAfter.includes(phase)) {
        return { status: "paused", reason: `paused after ${phase} (pause_after). mas continue goes on with ${next}.`, code: 0 };
      }
    }
  }

  /** Runs one phase until its outputs are in place; returns a Stop when it can't finish. */
  private async runPhase(phase: Phase, spec: PhaseSpec): Promise<Stop | null> {
    const { sys, config, state } = this;
    const runs = join(this.dir, "runs");
    const n = Math.max(0, ...((await sys.readdir(runs)) ?? []).map((d) => Number(new RegExp(`^${phase}-r(\\d+)$`).exec(d)?.[1] ?? 0))) + 1;
    const runId = `${phase}-r${n}`;
    const staging = join(this.dir, ".staging", runId);
    const outputs = allOutputs(spec, phase);
    const cfgRole = config.roles[spec.role];

    let prompt;
    try {
      prompt = await assemblePrompt(sys, this.masRoot, {
        feature: state.feature,
        phase,
        role: spec.role,
        roles: participatingRoles(config, state.phases),
        tracks: state.tracks,
        inputs: spec.inputs.map((i) => `${this.rel}/${i}`),
        staging: `${this.rel}/.staging/${runId}`,
        outputs,
      });
    } catch (e) {
      if (e instanceof MissingInstructions) return { status: "stopped", reason: `can't build the prompt: ${e.message}`, code: 1 };
      throw e;
    }
    const mcp = await this.mcpServers(cfgRole.mcp);
    await sys.mkdir(join(staging, "lessons"));
    await sys.mkdir(join(runs, runId));
    await sys.writeFile(join(runs, runId, "prompt.md"), `# System (appended)\n\n${prompt.system}\n\n# Prompt\n\n${prompt.prompt}\n`);

    let sessionId = sys.uuid();
    let resume = false;
    let message = prompt.prompt;
    let crashes = 0;
    for (;;) {
      const left = state.budget_usd - state.spent_usd;
      if (left <= 0) {
        return { status: "paused", reason: `budget reached ($${state.spent_usd.toFixed(2)} of $${state.budget_usd}). Raise budget_usd in state.yaml to go on.`, code: 0 };
      }
      const outcome = await runClaude(sys, config, {
        model: cfgRole.model,
        effort: cfgRole.effort,
        system: prompt.system,
        prompt: message,
        cwd: this.root,
        sessionId,
        resume,
        maxBudgetUsd: left,
        tools: DOCUMENT_TOOLS,
        mcpServers: mcp,
        logDir: join(runs, runId),
        label: spec.role,
      }, this.io);
      // First thing after every run, whatever its outcome: undo changes outside staging.
      const reverted = await this.revertOutsideStaging();
      this.recordCost(phase, runId, spec.role, cfgRole.model, outcome);
      sessionId = outcome.sessionId;

      if (outcome.kind === "blocked") {
        this.history(phase, runId, "blocked");
        return { status: "paused", reason: `the launch was blocked (wrapper/preflight). Nothing retried.\n${indent(outcome.stderr.slice(-8).join("\n") || outcome.text)}`, code: 1 };
      }
      if (outcome.kind === "budget") {
        this.history(phase, runId, "budget");
        return { status: "paused", reason: `budget reached during ${runId} ($${state.spent_usd.toFixed(2)} of $${state.budget_usd}).`, code: 0 };
      }
      if (outcome.kind === "refusal") {
        state.phase_counters.refusals++;
        if (state.phase_counters.refusals > config.limits.refusal_retries) {
          this.history(phase, runId, "refused");
          return { status: "stopped", reason: `the model refused ${phase} again. Check runs/${runId}/ and decide how to go on.`, code: 1 };
        }
        this.io.out(`  ! refusal; retrying once with a new session`);
        await this.resetStaging(staging);
        ({ sessionId, resume, message } = { sessionId: sys.uuid(), resume: false, message: prompt.prompt });
        continue;
      }
      if (outcome.kind === "crash") {
        if (++crashes > 1) {
          this.history(phase, runId, "crashed");
          return { status: "stopped", reason: `${runId} crashed twice: ${outcome.text}. Logs: ${this.rel}/runs/${runId}/`, code: 1 };
        }
        this.io.out(`  ! crash (${outcome.text}); starting a new session`);
        await this.resetStaging(staging);
        ({ sessionId, resume, message } = { sessionId: sys.uuid(), resume: false, message: prompt.prompt });
        continue;
      }

      // done: check what changed, then what was written
      const problems: string[] = [];
      if (reverted) problems.push(`You changed files outside your staging folder; they were reverted:\n${indent(reverted)}`);
      const v = await validateOutputs(sys, staging, join(this.masRoot, "templates"), outputs);
      problems.push(...v.problems);
      if (problems.length) {
        state.phase_counters.format_fixes++;
        if (state.phase_counters.format_fixes > config.limits.format_fixes) {
          this.history(phase, runId, "format");
          return { status: "stopped", reason: `${phase} output still invalid after ${config.limits.format_fixes} fixes:\n${indent(problems.join("\n"))}`, code: 1 };
        }
        this.io.out(`  ! fixing output (${state.phase_counters.format_fixes}/${config.limits.format_fixes}):\n${indent(problems.join("\n"), 4)}`);
        resume = true;
        message = `Your output is not accepted yet. Fix these problems, writing only to ${this.rel}/.staging/${runId}/:\n\n${problems.map((p) => `- ${p}`).join("\n")}`;
        continue;
      }
      if (v.blocker) {
        await this.moveOutputs(staging, outputs);
        this.history(phase, runId, "blocker");
        state.phase_counters.blockers++;
        return { status: "waiting_answer", reason: `BLOCKER in ${phase}:\n${indent(v.blocker)}\n(mas answer is not built yet.)`, code: 0 };
      }
      await this.moveOutputs(staging, outputs);
      this.history(phase, runId, "done");
      this.io.out(`  ✓ ${outputs.map((o) => o.file).join(", ")}`);
      return null;
    }
  }

  /** The role's MCP servers from tools/mcp.json; missing ones are reported and left out. */
  private async mcpServers(names: string[]): Promise<Record<string, unknown>> {
    if (!names.length) return {};
    const text = await this.sys.readFile(join(this.masRoot, "tools/mcp.json"));
    let registry: Record<string, unknown> = {};
    try {
      registry = (JSON.parse(text ?? "{}") as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};
    } catch {
      this.io.out("  ! tools/mcp.json is not valid JSON; running without MCP servers");
    }
    const missing = names.filter((n) => !(n in registry));
    if (missing.length) this.io.out(`  ! MCP servers not set up yet (tools/mcp.json): ${missing.join(", ")}; running without them`);
    return Object.fromEntries(names.filter((n) => n in registry).map((n) => [n, registry[n]]));
  }

  /**
   * The git diff check (CONCEPT.md section 12.1): the tree was clean before the run and staging is
   * git-ignored, so any change is the agent's and is reverted. Returns what was changed, or "".
   */
  private async revertOutsideStaging(): Promise<string> {
    const changes = await this.dirty();
    if (!changes) return "";
    await this.git("restore", "--source=HEAD", "--staged", "--worktree", "--", ":/");
    await this.git("clean", "-fdq", "--", ":/"); // untracked, not ignored: created by the agent
    this.io.out(`  ! reverted changes outside staging:\n${indent(changes, 4)}`);
    return changes;
  }

  private async resetStaging(staging: string): Promise<void> {
    await this.sys.remove(staging);
    await this.sys.mkdir(join(staging, "lessons"));
  }

  private async moveOutputs(staging: string, outputs: { file: string }[]): Promise<void> {
    for (const o of outputs) {
      await this.sys.mkdir(dirname(join(this.dir, o.file)));
      await this.sys.rename(join(staging, o.file), join(this.dir, o.file));
    }
    await this.sys.remove(staging);
  }

  private history(phase: Phase, run: string, result: string): void {
    this.state.history.push({ phase, run, result, at: this.at() });
  }

  /** costs.log (tab-separated: time, phase, run, role, model, USD) and spent_usd (CONCEPT.md section 7.10). */
  private recordCost(phase: Phase, run: string, role: string, model: string, o: Outcome): void {
    const { state, config } = this;
    state.spent_usd = Math.round((state.spent_usd + o.costUsd) * 10_000) / 10_000;
    this.costLines.push(`${this.at()}\t${phase}\t${run}\t${role}\t${model}\t${o.costUsd.toFixed(4)}\n`);
    this.io.out(`  $ ${o.costUsd.toFixed(2)} this run · $${state.spent_usd.toFixed(2)} of $${state.budget_usd} spent`);
    if (!this.warnedBudget && state.spent_usd >= state.budget_usd * config.limits.budgetWarnAt) {
      this.warnedBudget = true;
      this.io.out(`  ! ${Math.round((state.spent_usd / state.budget_usd) * 100)}% of the feature budget is spent`);
    }
  }

  /** Writes state.yaml and commits the feature folder. False (after reporting) when the commit fails. */
  async save(what: string): Promise<boolean> {
    await this.sys.writeFile(join(this.dir, "state.yaml"), renderState(this.state));
    if (this.costLines.length) await this.sys.appendFile(join(this.dir, "costs.log"), this.costLines.splice(0).join(""));
    await this.git("add", "--", this.rel);
    if (!(await this.git("diff", "--cached", "--quiet", "--", this.rel)).code) return true; // nothing changed
    const firstLine = what.split("\n")[0] as string;
    const r = await this.git("commit", "-q", "-m", `mas(${this.state.feature}): ${firstLine}`, "--", this.rel);
    if (r.code !== 0) {
      this.io.err(`mas continue: committing ${this.rel} failed; state.yaml is written but not committed:\n${indent((r.stderr || r.stdout).trim())}`);
      return false;
    }
    return true;
  }
}

function indent(text: string, n = 2): string {
  return text.split("\n").map((l) => `${" ".repeat(n)}${l}`).join("\n");
}
