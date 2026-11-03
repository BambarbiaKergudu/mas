import { basename, dirname, join, matchesGlob } from "node:path";
import { MissingInstructions, assemblePrompt, type Prompt } from "./assemble.js";
import type { Config, Model, Phase } from "./config.js";
import type { Ctx } from "./doctor.js";
import { lockHolder, notify, openFeature, releaseLock, takeLock, type OpenedFeature } from "./feature.js";
import type { Io } from "./install.js";
import { PHASE_SPECS, allOutputs, nextPhase, participatingRoles, validateOutputs, type OutputSpec, type PhaseSpec } from "./phases.js";
import type { Ask } from "./prompt.js";
import { DOCUMENT_TOOLS, runClaude } from "./runner.js";
import { estimateSessionCost, sessionArgs } from "./session.js";
import { renderState, type State } from "./state.js";
import type { Sys } from "./sys.js";

// `mas continue [feature]`: runs the feature's phases from `current` (CONCEPT.md sections 7.3–7.6, 7.10).

export interface ContinueOptions {
  feature?: string;
}

/** Why the loop stopped; becomes the state's status and the commit message. */
export interface Stop {
  status: State["status"];
  reason: string;
  /** Exit code of the mas command. */
  code: number;
}

export const USER_REJECTIONS = "reports/user-rejections.md";

export async function continueFeature(ctx: Ctx, io: Io, ask: Ask | undefined, opts: ContinueOptions): Promise<number> {
  const f = await openFeature(ctx, io, "mas continue", opts.feature, true);
  if (!f) return 1;
  if (f.state.status === "done") {
    io.out(`${f.feature} is done.`);
    return 0;
  }
  if (f.state.status === "waiting_approval") {
    io.err(`mas continue: ${f.feature} is waiting for your approval of ${f.state.current}: mas approve, or mas reject "…".`);
    return 1;
  }
  if (f.state.status === "waiting_answer") {
    io.err(`mas continue: ${f.feature} is waiting for your answer to a BLOCKER in ${f.state.current} (mas answer is not built yet).`);
    return 1;
  }
  return driveFeature(ctx, io, ask, f);
}

/** Runs the phase loop under the feature lock until it stops; shared by continue, approve and reject. */
export async function driveFeature(ctx: Ctx, io: Io, ask: Ask | undefined, f: OpenedFeature): Promise<number> {
  const { sys, masRoot } = ctx;
  if (!(await takeLock(sys, f.dir))) {
    io.err(`mas: another mas (pid ${await lockHolder(sys, f.dir)}) is running ${f.feature}.`);
    return 1;
  }
  try {
    const version = await sys.exec("git", ["-C", masRoot, "describe", "--always", "--dirty", "--abbrev=7"]);
    if (version.code === 0 && version.stdout.trim() !== f.state.mas_version) {
      io.out(`! mas changed since this feature started (${f.state.mas_version} → ${version.stdout.trim()}).`);
    }
    const run = new FeatureRun(sys, io, ask, masRoot, f);
    const stop = await run.loop();
    f.state.status = stop.status;
    const saved = await run.save(stop.reason);
    const icon = stop.status === "done" ? "✓" : stop.code === 0 ? "⏸" : "✗";
    io.out(`\n${icon} ${stop.reason}`);
    if (["waiting_approval", "waiting_answer", "paused"].includes(stop.status) || stop.code !== 0) {
      await notify(sys, f.config, `${f.feature}: ${stop.reason}`);
    }
    return saved ? stop.code : 1;
  } finally {
    await releaseLock(sys, f.dir);
  }
}

/** One changed path from `git status --porcelain=v1 -z -uall`. */
interface Change {
  status: string;
  path: string;
  untracked: boolean;
  /** For renames: the old path. */
  from?: string;
}

export function parseStatusZ(out: string): Change[] {
  const parts = out.split("\0");
  const changes: Change[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i] as string;
    if (e.length < 4) continue;
    const status = e.slice(0, 2);
    // New files (untracked, or staged as added) can't be restored from HEAD: they are removed instead.
    const c: Change = { status, path: e.slice(3), untracked: status === "??" || status[0] === "A" };
    if (status.includes("R") || status.includes("C")) c.from = parts[++i];
    changes.push(c);
  }
  return changes;
}

/** The phase loop for one feature; only this (and approve/reject through save) writes state.yaml. */
export class FeatureRun {
  private readonly config: Config;
  private readonly state: State;
  private warnedBudget = false;
  /** costs.log lines not yet written; written with state.yaml, so nothing of mas's is dirty during a run. */
  private costLines: string[] = [];
  /** Allowed project changes (spec.projectWrites) to commit with the phase. */
  private projectChanges = new Set<string>();

  constructor(
    private readonly sys: Sys,
    private readonly io: Io,
    private readonly ask: Ask | undefined,
    private readonly masRoot: string,
    private readonly f: OpenedFeature,
  ) {
    this.config = f.config;
    this.state = f.state;
  }

  private at(): string {
    return `${new Date(this.sys.now()).toISOString().slice(0, 16)}Z`;
  }

  async loop(): Promise<Stop> {
    const { state, config } = this;
    for (;;) {
      const phase = state.current;
      const spec = PHASE_SPECS[phase];
      if (!spec) {
        return { status: "stopped", reason: `${phase} can't run yet (not built). The feature waits there.`, code: 0 };
      }
      const changes = await this.f.dirty();
      if (changes) {
        return { status: "stopped", reason: `the working tree is not clean before ${phase}:\n${indent(changes)}\nCommit or stash, then mas continue.`, code: 1 };
      }
      this.io.out(`\n▶ ${phase} (${spec.agent}${spec.interactive ? ", interactive" : ""})`);
      const stop = await this.runPhase(phase, spec);
      if (stop) return stop;
      state.phase_counters = { format_fixes: 0, blockers: 0, refusals: 0 };

      if (config.phases[phase].approval === "always" || config.defaults.pauseAfter.includes(phase)) {
        const files = spec.outputs.map((o) => `${this.f.rel}/${o.file}`).join(", ");
        return { status: "waiting_approval", reason: `${phase} is ready for your approval: ${files}\nmas approve, or mas reject "what to change"`, code: 0 };
      }
      const next = nextPhase(state.phases, phase);
      if (!next) return { status: "done", reason: `${state.feature} is done.`, code: 0 };
      state.current = next;
      if (!(await this.save(`${phase} done`))) return { status: "stopped", reason: "could not commit", code: 1 };
    }
  }

  /** Feature-folder inputs: the phase's own, plus the last rejected version and your rejection comments. */
  private async inputs(spec: PhaseSpec): Promise<string[]> {
    const inputs = [...spec.inputs];
    const history = (await this.sys.readdir(join(this.f.dir, "history"))) ?? [];
    for (const o of spec.outputs) {
      const stem = basename(o.file, ".md");
      const versions = history.map((h) => Number(new RegExp(`^${stem}\\.v(\\d+)\\.md$`).exec(h)?.[1] ?? 0)).filter(Boolean);
      if (versions.length) inputs.push(`history/${stem}.v${Math.max(...versions)}.md`);
    }
    if (await this.sys.exists(join(this.f.dir, USER_REJECTIONS))) inputs.push(USER_REJECTIONS);
    return inputs;
  }

  /** Runs one phase until its outputs are in place; returns a Stop when it can't finish. */
  private async runPhase(phase: Phase, spec: PhaseSpec): Promise<Stop | null> {
    const { sys, config, state, f } = this;
    const runs = join(f.dir, "runs");
    const n = Math.max(0, ...((await sys.readdir(runs)) ?? []).map((d) => Number(new RegExp(`^${phase}-r(\\d+)$`).exec(d)?.[1] ?? 0))) + 1;
    const runId = `${phase}-r${n}`;
    const staging = join(f.dir, ".staging", runId);
    const outputs = allOutputs(spec, phase);

    let prompt: Prompt;
    try {
      prompt = await assemblePrompt(sys, this.masRoot, {
        feature: state.feature,
        phase,
        agent: spec.agent,
        roles: participatingRoles(config, state.phases),
        tracks: state.tracks,
        inputs: (await this.inputs(spec)).map((i) => `${f.rel}/${i}`),
        staging: `${f.rel}/.staging/${runId}`,
        outputs,
      });
    } catch (e) {
      if (e instanceof MissingInstructions) return { status: "stopped", reason: `can't build the prompt: ${e.message}`, code: 1 };
      throw e;
    }
    await sys.mkdir(join(staging, "lessons"));
    await sys.mkdir(join(runs, runId));
    await sys.writeFile(join(runs, runId, "prompt.md"), `# System (appended)\n\n${prompt.system}\n\n# Prompt\n\n${prompt.prompt}\n`);
    const ctx = { phase, spec, runId, staging, outputs, prompt };
    return spec.interactive ? this.runInteractive(ctx) : this.runHeadless(ctx);
  }

  private async runHeadless(c: RunContext): Promise<Stop | null> {
    const { sys, config, state, f } = this;
    const { phase, spec, runId, staging, outputs, prompt } = c;
    if (spec.agent === "clarify") throw new Error("the Clarify session is interactive");
    const role = config.roles[spec.agent];
    const mcp = await this.mcpServers(role.mcp);
    let sessionId = sys.uuid();
    let resume = false;
    let message = prompt.prompt;
    let crashes = 0;
    for (;;) {
      const left = state.budget_usd - state.spent_usd;
      if (left <= 0) return this.budgetStop();
      const outcome = await runClaude(sys, config, {
        model: role.model, effort: role.effort, system: prompt.system, prompt: message, cwd: f.root,
        sessionId, resume, maxBudgetUsd: left, tools: DOCUMENT_TOOLS, mcpServers: mcp,
        logDir: join(f.dir, "runs", runId), label: spec.agent,
      }, this.io);
      // First thing after every run, whatever its outcome: undo changes outside staging.
      const reverted = await this.revertDisallowed(spec.projectWrites ?? []);
      this.recordCost(phase, runId, spec.agent, role.model, outcome.costUsd, false);
      sessionId = outcome.sessionId;

      if (outcome.kind === "blocked") {
        this.history(phase, runId, "blocked");
        return { status: "paused", reason: `the launch was blocked (wrapper/preflight). Nothing retried.\n${indent(outcome.stderr.slice(-8).join("\n") || outcome.text)}`, code: 1 };
      }
      if (outcome.kind === "budget") {
        this.history(phase, runId, "budget");
        return { status: "paused", reason: `budget reached during ${runId} ($${state.spent_usd.toFixed(2)} of $${state.budget_usd}).`, code: 0 };
      }
      if (outcome.kind === "refusal" || outcome.kind === "crash") {
        const refusal = outcome.kind === "refusal";
        if (refusal) state.phase_counters.refusals++;
        else crashes++;
        if (refusal ? state.phase_counters.refusals > config.limits.refusal_retries : crashes > 1) {
          this.history(phase, runId, refusal ? "refused" : "crashed");
          return refusal
            ? { status: "stopped", reason: `the model refused ${phase} again. Check runs/${runId}/ and decide how to go on.`, code: 1 }
            : { status: "stopped", reason: `${runId} crashed twice: ${outcome.text}. Logs: ${f.rel}/runs/${runId}/`, code: 1 };
        }
        this.io.out(refusal ? "  ! refusal; retrying once with a new session" : `  ! crash (${outcome.text}); starting a new session`);
        await this.resetStaging(staging);
        ({ sessionId, resume, message } = { sessionId: sys.uuid(), resume: false, message: prompt.prompt });
        continue;
      }

      const checked = await this.check(c, reverted);
      if (checked === "ok" || typeof checked === "object") return checked === "ok" ? null : checked;
      resume = true;
      message = checked;
    }
  }

  private async runInteractive(c: RunContext): Promise<Stop | null> {
    const { sys, config, state, f } = this;
    const { phase, spec, runId, prompt } = c;
    const session = config.phases[phase].session;
    if (!session) return { status: "stopped", reason: `${phase} has no session model in config.yaml.`, code: 1 };
    if (!this.ask) {
      return { status: "stopped", reason: `${phase} is an interactive session and needs a terminal. Run mas continue in one.`, code: 1 };
    }
    let sessionId = sys.uuid();
    let resume = false;
    let message = `Let's start ${phase} for ${state.feature}. Read the inputs listed in your task, then begin.`;
    for (;;) {
      if (state.budget_usd - state.spent_usd <= 0) return this.budgetStop();
      this.io.out(`  Claude Code opens here. When ${spec.outputs.map((o) => o.file).join(", ")} is written, leave with /exit.`);
      this.io.out(`  Skills: /mas:grill-me, /mas:grill-with-docs · cost is estimated afterwards, the budget can't stop the session.\n`);
      const code = await sys.runInteractive(config.claude.command, sessionArgs(config, {
        model: session.model, effort: session.effort,
        system: `${prompt.system}\n\n---\n\n${prompt.prompt}`, message, sessionId, resume,
        pluginDir: join(this.masRoot, "skills"), name: `mas ${state.feature} ${phase}`,
      }), { cwd: f.root });
      const reverted = await this.revertDisallowed(spec.projectWrites ?? []);
      const estimate = await estimateSessionCost(sys, config, sessionId, session.model);
      if (!estimate.found) {
        this.history(phase, runId, "blocked");
        return { status: "paused", reason: `the session didn't start (wrapper/preflight refused, or claude exited with ${code}). Nothing retried.`, code: 1 };
      }
      if (estimate.unpriced.length) this.io.out(`  ! no price for ${estimate.unpriced.join(", ")}; estimated at ${session.model} prices`);
      this.recordCost(phase, runId, spec.agent, session.model, estimate.usd, true);

      const checked = await this.check(c, reverted);
      if (checked === "ok" || typeof checked === "object") return checked === "ok" ? null : checked;
      const answer = await this.ask("  Resume the session to fix this? [Y/n] ");
      if (answer === null || /^n/i.test(answer.trim())) {
        this.history(phase, runId, "unfinished");
        return { status: "stopped", reason: `${phase} isn't finished. mas continue starts a new session.`, code: 0 };
      }
      resume = true;
      message = checked;
    }
  }

  /**
   * After a finished run: diff-check result + output validation. Returns "ok" (outputs moved into
   * place), a Stop, or the message that sends the agent back to fix its output.
   */
  private async check(c: RunContext, reverted: string): Promise<"ok" | Stop | string> {
    const { sys, config, state, f } = this;
    const { phase, runId, staging, outputs } = c;
    const problems: string[] = [];
    if (reverted) problems.push(`You changed files you may not change; they were reverted:\n${indent(reverted)}`);
    const v = await validateOutputs(sys, staging, join(this.masRoot, "templates"), outputs);
    problems.push(...v.problems);
    if (problems.length) {
      state.phase_counters.format_fixes++;
      if (state.phase_counters.format_fixes > config.limits.format_fixes) {
        this.history(phase, runId, "format");
        return { status: "stopped", reason: `${phase} output still invalid after ${config.limits.format_fixes} fixes:\n${indent(problems.join("\n"))}`, code: 1 };
      }
      this.io.out(`  ! output not accepted (fix ${state.phase_counters.format_fixes}/${config.limits.format_fixes}):\n${indent(problems.join("\n"), 4)}`);
      return `Your output is not accepted yet. Fix these problems, writing only to ${f.rel}/.staging/${runId}/:\n\n${problems.map((p) => `- ${p}`).join("\n")}`;
    }
    await this.moveOutputs(staging, outputs);
    if (v.blocker) {
      this.history(phase, runId, "blocker");
      state.phase_counters.blockers++;
      return { status: "waiting_answer", reason: `BLOCKER in ${phase}:\n${indent(v.blocker)}\n(mas answer is not built yet.)`, code: 0 };
    }
    this.history(phase, runId, "done");
    this.io.out(`  ✓ ${[...outputs.map((o) => o.file), ...this.projectChanges].join(", ")}`);
    return "ok";
  }

  private budgetStop(): Stop {
    const s = this.state;
    return { status: "paused", reason: `budget reached ($${s.spent_usd.toFixed(2)} of $${s.budget_usd}). Raise budget_usd in state.yaml to go on.`, code: 0 };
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
   * The git diff check (CONCEPT.md section 12.1). The tree was clean before the run and staging is
   * git-ignored, so every change is the agent's. Changes matching `allowed` are kept (and committed
   * with the phase); everything else is reverted. Returns the reverted changes, or "".
   */
  private async revertDisallowed(allowed: string[]): Promise<string> {
    const out = (await this.f.git("status", "--porcelain=v1", "-z", "-uall")).stdout;
    const bad: Change[] = [];
    for (const c of parseStatusZ(out)) {
      if (allowed.some((g) => matchesGlob(c.path, g)) && (!c.from || allowed.some((g) => matchesGlob(c.from as string, g)))) {
        this.projectChanges.add(c.path);
        if (c.from) this.projectChanges.add(c.from);
      } else {
        bad.push(c);
      }
    }
    if (!bad.length) return "";
    const tracked = bad.filter((c) => !c.untracked).flatMap((c) => (c.from ? [c.from] : [c.path]));
    if (tracked.length) await this.f.git("restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked);
    const added = bad.filter((c) => c.untracked && c.status !== "??").map((c) => c.path);
    if (added.length) await this.f.git("reset", "-q", "--", ...added);
    for (const c of bad) {
      if (c.untracked || c.from) await this.sys.remove(join(this.f.root, c.path)); // created by the agent
    }
    const report = bad.map((c) => `${c.status} ${c.from ? `${c.from} -> ` : ""}${c.path}`).join("\n");
    this.io.out(`  ! reverted changes the agent may not make:\n${indent(report, 4)}`);
    return report;
  }

  private async resetStaging(staging: string): Promise<void> {
    await this.sys.remove(staging);
    await this.sys.mkdir(join(staging, "lessons"));
  }

  private async moveOutputs(staging: string, outputs: OutputSpec[]): Promise<void> {
    for (const o of outputs) {
      await this.sys.mkdir(dirname(join(this.f.dir, o.file)));
      await this.sys.rename(join(staging, o.file), join(this.f.dir, o.file));
    }
    await this.sys.remove(staging);
  }

  private history(phase: Phase, run: string, result: string): void {
    this.state.history.push({ phase, run, result, at: this.at() });
  }

  /**
   * costs.log (tab-separated: time, phase, run, agent, model, USD, and "estimated" for interactive
   * sessions) and spent_usd (CONCEPT.md section 7.10).
   */
  private recordCost(phase: Phase, run: string, agent: string, model: Model, usd: number, estimated: boolean): void {
    const { state, config } = this;
    state.spent_usd = Math.round((state.spent_usd + usd) * 10_000) / 10_000;
    this.costLines.push(`${this.at()}\t${phase}\t${run}\t${agent}\t${model}\t${usd.toFixed(4)}${estimated ? "\testimated" : ""}\n`);
    this.io.out(`  $ ${estimated ? "~" : ""}${usd.toFixed(2)} this run · $${state.spent_usd.toFixed(2)} of $${state.budget_usd} spent`);
    if (!this.warnedBudget && state.spent_usd >= state.budget_usd * config.limits.budgetWarnAt) {
      this.warnedBudget = true;
      this.io.out(`  ! ${Math.round((state.spent_usd / state.budget_usd) * 100)}% of the feature budget is spent`);
    }
  }

  /** Writes state.yaml (+ pending costs) and commits the feature folder and allowed project changes. */
  async save(what: string): Promise<boolean> {
    await this.sys.writeFile(join(this.f.dir, "state.yaml"), renderState(this.state));
    if (this.costLines.length) await this.sys.appendFile(join(this.f.dir, "costs.log"), this.costLines.splice(0).join(""));
    const paths = [this.f.rel, ...this.projectChanges];
    this.projectChanges.clear();
    return commitPaths(this.f, this.io, what, paths);
  }
}

interface RunContext {
  phase: Phase;
  spec: PhaseSpec;
  runId: string;
  staging: string;
  outputs: OutputSpec[];
  prompt: Prompt;
}

/** Stages and commits `paths` as `mas(<feature>): <first line of what>`; false (after reporting) on failure. */
export async function commitPaths(f: OpenedFeature, io: Io, what: string, paths: string[]): Promise<boolean> {
  await f.git("add", "-A", "--", ...paths);
  if (!(await f.git("diff", "--cached", "--quiet", "--", ...paths)).code) return true; // nothing changed
  const r = await f.git("commit", "-q", "-m", `mas(${f.feature}): ${what.split("\n")[0]}`, "--", ...paths);
  if (r.code !== 0) {
    io.err(`mas: committing ${f.rel} failed; files are written but not committed:\n${indent((r.stderr || r.stdout).trim())}`);
    return false;
  }
  return true;
}

export function indent(text: string, n = 2): string {
  return text.split("\n").map((l) => `${" ".repeat(n)}${l}`).join("\n");
}
