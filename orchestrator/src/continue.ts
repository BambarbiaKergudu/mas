import { basename, dirname, join, matchesGlob } from "node:path";
import { MissingInstructions, assemblePrompt, type Prompt } from "./assemble.js";
import type { Config, Model, Phase } from "./config.js";
import type { Ctx } from "./doctor.js";
import { lockHolder, notify, openFeature, releaseLock, takeLock, type OpenedFeature } from "./feature.js";
import type { Io } from "./install.js";
import { PHASE_SPECS, allOutputs, contributorsFor, lessonsOutput, nextPhase, participatingRoles, validateOutputs, type Agent, type Contribution, type OutputSpec, type PhaseSpec } from "./phases.js";
import { checkContribution, checkPlan, type Contribution as PlanContribution } from "./planning.js";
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

  /** Feature-folder inputs: the phase's own, existing optional ones, the last rejected version, your rejection comments. */
  private async inputs(spec: PhaseSpec): Promise<string[]> {
    const inputs = [...spec.inputs];
    for (const o of spec.optionalInputs ?? []) if (await this.sys.exists(join(this.f.dir, o))) inputs.push(o);
    const history = (await this.sys.readdir(join(this.f.dir, "history"))) ?? [];
    for (const o of spec.outputs) {
      const stem = basename(o.file, ".md");
      const versions = history.map((h) => Number(new RegExp(`^${stem}\\.v(\\d+)\\.md$`).exec(h)?.[1] ?? 0)).filter(Boolean);
      if (versions.length) inputs.push(`history/${stem}.v${Math.max(...versions)}.md`);
    }
    if (await this.sys.exists(join(this.f.dir, USER_REJECTIONS))) inputs.push(USER_REJECTIONS);
    return inputs;
  }

  /** One run, or draft → each contributor → merge when the phase has contributors (CONCEPT.md section 4.3). */
  private steps(phase: Phase, spec: PhaseSpec, runId: string): Step[] {
    const own = allOutputs(spec, phase);
    const contributors = contributorsFor(this.config, phase, this.state.phases);
    if (!spec.contributions || !contributors.length) return [{ kind: "main", name: "main", agent: spec.agent, outputs: own, extraInputs: [] }];
    const draft = spec.outputs.map((o) => `.staging/${runId}/${o.file}`);
    const contributions = contributors.map((r) => spec.contributions?.[r] as Contribution);
    return [
      { kind: "draft", name: "draft", agent: spec.agent, outputs: own, extraInputs: [] },
      ...contributors.map((r, i): Step => ({
        kind: "contribute", name: r, agent: r, outputs: [contributions[i] as Contribution, lessonsOutput(r, phase)], extraInputs: draft,
      })),
      { kind: "merge", name: "merge", agent: spec.agent, outputs: own, extraInputs: [...draft, ...contributions.map((c) => `.staging/${runId}/${c.file}`)] },
    ];
  }

  /** Runs one phase until its outputs are in place; returns a Stop when it can't finish. */
  private async runPhase(phase: Phase, spec: PhaseSpec): Promise<Stop | null> {
    const { sys, config, state, f } = this;
    const runs = join(f.dir, "runs");
    const n = Math.max(0, ...((await sys.readdir(runs)) ?? []).map((d) => Number(new RegExp(`^${phase}-r(\\d+)$`).exec(d)?.[1] ?? 0))) + 1;
    const runId = `${phase}-r${n}`;
    const staging = join(f.dir, ".staging", runId);
    await sys.mkdir(join(staging, "lessons"));
    await sys.mkdir(join(runs, runId));
    const inputs = await this.inputs(spec);
    const steps = this.steps(phase, spec, runId);
    const written: OutputSpec[] = [];
    let ownerSession: string | undefined;

    for (const step of steps) {
      if (step.kind !== "main") this.io.out(`  · ${step.kind}${step.kind === "contribute" ? ` (${step.agent})` : ""}`);
      const logDir = step.kind === "main" ? join(runs, runId) : join(runs, runId, step.name);
      let prompt: Prompt;
      try {
        prompt = await assemblePrompt(sys, this.masRoot, {
          feature: state.feature,
          phase,
          agent: step.agent,
          ...(step.kind !== "main" && { step: step.kind }),
          roles: participatingRoles(config, state.phases),
          tracks: state.tracks,
          inputs: [...inputs, ...step.extraInputs].map((i) => `${f.rel}/${i}`),
          staging: `${f.rel}/.staging/${runId}`,
          outputs: step.outputs,
        });
      } catch (e) {
        if (e instanceof MissingInstructions) return { status: "stopped", reason: `can't build the prompt: ${e.message}`, code: 1 };
        throw e;
      }
      await sys.mkdir(logDir);
      await sys.writeFile(join(logDir, "prompt.md"), `# System (appended)\n\n${prompt.system}\n\n# Prompt\n\n${prompt.prompt}\n`);
      const resume = step.kind === "merge" && ownerSession
        ? { session: ownerSession, message: `Step: merge. The contributions are written:\n${step.extraInputs.slice(spec.outputs.length).map((i) => `- ${f.rel}/${i}`).join("\n")}\n\nUpdate ${f.rel}/.staging/${runId}/${spec.outputs[0]?.file} as the phase's "Step: merge" says, then reply with one line.` }
        : undefined;
      const sc: StepContext = { phase, spec, runId, staging, step, prompt, logDir, resume };
      const r = spec.interactive ? await this.runInteractive(sc) : await this.runHeadless(sc);
      written.push(...step.outputs.filter((o) => !written.some((w) => w.file === o.file)));
      if ("stop" in r) {
        if (r.stop.status === "waiting_answer") await this.moveOutputs(staging, written);
        return r.stop;
      }
      if (step.kind === "draft") ownerSession = r.sessionId;
    }
    await this.moveOutputs(staging, written);
    this.history(phase, runId, "done");
    this.io.out(`  ✓ ${[...written.map((o) => o.file), ...this.projectChanges].join(", ")}`);
    return null;
  }

  private async runHeadless(c: StepContext): Promise<StepResult> {
    const { sys, config, state, f } = this;
    const { phase, step, prompt } = c;
    if (step.agent === "clarify") throw new Error("the Clarify session is interactive");
    const role = config.roles[step.agent];
    const run = this.runLabel(c);
    const mcp = await this.mcpServers(role.mcp);
    let sessionId = c.resume?.session ?? sys.uuid();
    let resume = Boolean(c.resume);
    let message = c.resume?.message ?? prompt.prompt;
    let crashes = 0;
    for (;;) {
      const left = state.budget_usd - state.spent_usd;
      if (left <= 0) return { stop: this.budgetStop() };
      const outcome = await runClaude(sys, config, {
        model: role.model, effort: role.effort, system: prompt.system, prompt: message, cwd: f.root,
        sessionId, resume, maxBudgetUsd: left, tools: DOCUMENT_TOOLS, mcpServers: mcp, logDir: c.logDir, label: step.agent,
      }, this.io);
      // First thing after every run, whatever its outcome: undo changes outside staging.
      const reverted = await this.revertDisallowed(c.spec.projectWrites ?? []);
      this.recordCost(phase, run, step.agent, role.model, outcome.costUsd, false);
      sessionId = outcome.sessionId;

      if (outcome.kind === "blocked") {
        this.history(phase, run, "blocked");
        return { stop: { status: "paused", reason: `the launch was blocked (wrapper/preflight). Nothing retried.\n${indent(outcome.stderr.slice(-8).join("\n") || outcome.text)}`, code: 1 } };
      }
      if (outcome.kind === "budget") {
        this.history(phase, run, "budget");
        return { stop: { status: "paused", reason: `budget reached during ${run} ($${state.spent_usd.toFixed(2)} of $${state.budget_usd}).`, code: 0 } };
      }
      if (outcome.kind === "refusal" || outcome.kind === "crash") {
        const refusal = outcome.kind === "refusal";
        if (refusal) state.phase_counters.refusals++;
        else crashes++;
        if (refusal ? state.phase_counters.refusals > config.limits.refusal_retries : crashes > 1) {
          this.history(phase, run, refusal ? "refused" : "crashed");
          return {
            stop: refusal
              ? { status: "stopped", reason: `the model refused ${phase} again. Check ${f.rel}/runs/${run}/ and decide how to go on.`, code: 1 }
              : { status: "stopped", reason: `${run} crashed twice: ${outcome.text}. Logs: ${f.rel}/runs/${run}/`, code: 1 },
          };
        }
        this.io.out(refusal ? "  ! refusal; retrying once with a new session" : `  ! crash (${outcome.text}); starting a new session`);
        await this.clearOutputs(c.staging, step.kind === "merge" ? [] : step.outputs); // a merge starts from the draft again
        ({ sessionId, resume, message } = { sessionId: sys.uuid(), resume: false, message: prompt.prompt });
        continue;
      }

      const checked = await this.check(c, reverted);
      if (checked === "ok") return { sessionId };
      if (typeof checked === "object") return { stop: checked };
      resume = true;
      message = checked;
    }
  }

  private async runInteractive(c: StepContext): Promise<StepResult> {
    const { sys, config, state, f } = this;
    const { phase, spec, prompt } = c;
    const run = this.runLabel(c);
    const session = config.phases[phase].session;
    if (!session) return { stop: { status: "stopped", reason: `${phase} has no session model in config.yaml.`, code: 1 } };
    if (!this.ask) {
      return { stop: { status: "stopped", reason: `${phase} is an interactive session and needs a terminal. Run mas continue in one.`, code: 1 } };
    }
    let sessionId = sys.uuid();
    let resume = false;
    let message = `Let's start ${phase} for ${state.feature}. Read the inputs listed in your task, then begin.`;
    for (;;) {
      if (state.budget_usd - state.spent_usd <= 0) return { stop: this.budgetStop() };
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
        this.history(phase, run, "blocked");
        return { stop: { status: "paused", reason: `the session didn't start (wrapper/preflight refused, or claude exited with ${code}). Nothing retried.`, code: 1 } };
      }
      if (estimate.unpriced.length) this.io.out(`  ! no price for ${estimate.unpriced.join(", ")}; estimated at ${session.model} prices`);
      this.recordCost(phase, run, c.step.agent, session.model, estimate.usd, true);

      const checked = await this.check(c, reverted);
      if (checked === "ok") return { sessionId };
      if (typeof checked === "object") return { stop: checked };
      const answer = await this.ask("  Resume the session to fix this? [Y/n] ");
      if (answer === null || /^n/i.test(answer.trim())) {
        this.history(phase, run, "unfinished");
        return { stop: { status: "stopped", reason: `${phase} isn't finished. mas continue starts a new session.`, code: 0 } };
      }
      resume = true;
      message = checked;
    }
  }

  private runLabel(c: StepContext): string {
    return c.step.kind === "main" ? c.runId : `${c.runId}/${c.step.name}`;
  }

  /** Problems beyond the templates: plan coverage and contribution IDs (planning.ts). */
  private async extraChecks(c: StepContext): Promise<string[]> {
    if (c.phase !== "planning") return [];
    const read = async (rel: string) => (await this.sys.readFile(join(c.staging, rel))) ?? "";
    const requirements = (await this.sys.readFile(join(this.f.dir, "requirements.md"))) ?? "";
    if (c.step.kind === "contribute") {
      const contribution = c.step.outputs[0] as Contribution;
      return checkContribution({ file: contribution.file, text: await read(contribution.file), ids: contribution.ids }, requirements);
    }
    const contributions: PlanContribution[] = [];
    if (c.step.kind === "merge") {
      for (const r of contributorsFor(this.config, c.phase, this.state.phases)) {
        const spec = c.spec.contributions?.[r] as Contribution;
        contributions.push({ file: spec.file, text: await read(spec.file), ids: spec.ids });
      }
    }
    return checkPlan(await read("plan.md"), requirements, contributions, this.state.tracks);
  }

  /**
   * After a finished run: diff-check result, template validation and phase checks. Returns "ok",
   * a Stop, or the message that sends the agent back to fix its output.
   */
  private async check(c: StepContext, reverted: string): Promise<"ok" | Stop | string> {
    const { sys, config, state, f } = this;
    const { phase, runId, staging, step } = c;
    const run = this.runLabel(c);
    const problems: string[] = [];
    if (reverted) problems.push(`You changed files you may not change; they were reverted:\n${indent(reverted)}`);
    const v = await validateOutputs(sys, staging, join(this.masRoot, "templates"), step.outputs);
    problems.push(...v.problems);
    if (!v.problems.length) problems.push(...(await this.extraChecks(c)));
    if (problems.length) {
      state.phase_counters.format_fixes++;
      if (state.phase_counters.format_fixes > config.limits.format_fixes) {
        this.history(phase, run, "format");
        return { status: "stopped", reason: `${phase} output still invalid after ${config.limits.format_fixes} fixes:\n${indent(problems.join("\n"))}`, code: 1 };
      }
      this.io.out(`  ! output not accepted (fix ${state.phase_counters.format_fixes}/${config.limits.format_fixes}):\n${indent(problems.join("\n"), 4)}`);
      return `Your output is not accepted yet. Fix these problems, writing only to ${f.rel}/.staging/${runId}/:\n\n${problems.map((p) => `- ${p}`).join("\n")}`;
    }
    if (v.blocker) {
      this.history(phase, run, "blocker");
      state.phase_counters.blockers++;
      return { status: "waiting_answer", reason: `BLOCKER in ${phase}:\n${indent(v.blocker)}\n(mas answer is not built yet.)`, code: 0 };
    }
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

  /** Removes a step's outputs from staging before a new session; other steps' files stay. */
  private async clearOutputs(staging: string, outputs: OutputSpec[]): Promise<void> {
    for (const o of outputs) await this.sys.remove(join(staging, o.file));
  }

  /** Moves the staged outputs that exist into the feature folder, then removes staging. */
  private async moveOutputs(staging: string, outputs: OutputSpec[]): Promise<void> {
    for (const o of outputs) {
      if (!(await this.sys.exists(join(staging, o.file)))) continue;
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

/** One agent run inside a phase: the whole phase, or its draft / a contribution / the merge. */
interface Step {
  kind: "main" | "draft" | "contribute" | "merge";
  /** "main", "draft", "merge", or the contributor's role; names the log folder. */
  name: string;
  agent: Agent;
  outputs: OutputSpec[];
  /** Inputs beyond the phase's, relative to the feature folder (e.g. the staged draft). */
  extraInputs: string[];
}

interface StepContext {
  phase: Phase;
  spec: PhaseSpec;
  runId: string;
  staging: string;
  step: Step;
  prompt: Prompt;
  logDir: string;
  /** Continue this session with a message instead of starting a new one (the merge step). */
  resume?: { session: string; message: string };
}

type StepResult = { sessionId: string } | { stop: Stop };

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
