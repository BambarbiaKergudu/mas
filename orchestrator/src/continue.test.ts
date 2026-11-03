import { test } from "node:test";
import assert from "node:assert/strict";
import { approve, reject, status } from "./approve.js";
import { continueFeature, parseStatusZ } from "./continue.js";
import type { Ask } from "./prompt.js";
import { estimateSessionCost, messageCost, sessionArgs } from "./session.js";
import { parseState, renderState, type State } from "./state.js";
import type { SpawnOptions } from "./sys.js";
import { CONFIG, HOME, ROOT, WRAPPER, event, healthyMachine, masFiles, type FakeMachine } from "./testing.js";

const P = "/Users/me/Code/shop";
const F = "0001-reset";
const REL = `.agents/features/${F}`;
const DIR = `${P}/${REL}`;
const STAGING = `${DIR}/.staging/intake-r1`;

const BRIEF = `# Brief: reset

## Request
Reset password by email.

## Related knowledge
None found.

## Current project state
server/auth has login only.

## Open questions
1. Link lifetime?

## Knowledge for roles
Nothing role-specific.
`;
const LESSONS = "# Lessons\n\n## Lessons\nNothing notable.\n";
const GOOD = { "brief.md": BRIEF, "lessons/architect-intake.md": LESSONS };

const STATE: State = {
  feature: F, mas_version: "38ec5ff", created: "2026-11-02T09:30Z", base_branch: "main", branch: `feat/${F}`,
  mode: "auto", phases: ["intake", "clarify", "planning", "implementation", "acceptance", "publish", "save_kb"],
  skipped: ["design", "testing", "reviewing", "security_audit", "deploy"], tracks: ["be"], current: "intake",
  status: "stopped", counters: { major_retries: 0, minor_rounds: 0 }, phase_counters: { format_fixes: 0, blockers: 0, refusals: 0 },
  rejections: { requirements: 0, design_plan: 0, acceptance: 0 }, budget_usd: 5, spent_usd: 0, history: [],
};

/** One simulated Claude run. */
interface Turn {
  files?: Record<string, string>;
  /** Fields merged into the result event; null = no result event (crash). */
  result?: Record<string, unknown> | null;
  /** Claude never starts (wrapper refused). */
  blocked?: boolean;
  /** Changes the agent makes outside staging (git status lines). */
  dirty?: string;
}

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });

function feature(turns: Turn[], state: Partial<State> = {}) {
  const m: FakeMachine & { dirty: string; commits: string[]; prompts: string[] } = Object.assign(healthyMachine(), { dirty: "", commits: [] as string[], prompts: [] as string[] });
  Object.assign(m.files, masFiles());
  m.cwd = P;
  m.files[`${P}/.agents/project.yaml`] = `version: 1\nbase_branch: main\nchecks: npm run verify\ntests: ["tests/**"]\ntracks:\n  be: ["server/**"]\ngithub: { repo: me/shop }\n`;
  m.files[`${DIR}/state.yaml`] = renderState({ ...STATE, ...state });
  m.files[`${DIR}/request.md`] = "# Request: reset\n\nReset password by email.\n";
  Object.assign(m.execs, {
    [`git -C ${P} rev-parse --show-toplevel`]: ok(`${P}\n`),
    [`git -C ${P} branch --show-current`]: ok(`feat/${F}\n`),
    [`git -C ${ROOT} describe --always --dirty --abbrev=7`]: ok("38ec5ff\n"),
  });
  m.onExec = (line) => {
    if (line === `git -C ${P} status --porcelain`) return ok(m.dirty);
    if (line === `git -C ${P} status --porcelain=v1 -z -uall`) return ok(m.dirty ? `${m.dirty.split("\n").join("\0")}\0` : "");
    if (line.startsWith(`git -C ${P} add -A -- `)) return ok();
    if (line.startsWith(`git -C ${P} diff --cached --quiet -- `)) return { code: 1, stdout: "", stderr: "" };
    if (line.startsWith(`git -C ${P} restore `)) return (m.dirty = ""), ok();
    if (line.startsWith(`git -C ${P} commit -q -m `)) return m.commits.push(line.split(" -m ")[1]?.split(" -- ")[0] ?? ""), ok();
    return undefined;
  };
  const queue = [...turns];
  m.onSpawn = async (_cmd: string, args: string[], o: SpawnOptions) => {
    const t = queue.shift();
    assert.ok(t, "more Claude runs than expected");
    if (t.blocked) {
      o.onStderr("❌ preflight: kill switch");
      return 1;
    }
    const session = args[args.indexOf(args.includes("--resume") ? "--resume" : "--session-id") + 1];
    o.onStdout(event({ type: "system", subtype: "init", session_id: session, model: "claude-opus-5-5", mcp_servers: [] }));
    // The run's staging folder, as named in its prompt (task section, fix or merge message).
    const runId = /\.staging\/([^/`\s]+)\//.exec(args[args.indexOf("-p") + 1] ?? "")?.[1] ?? "intake-r1";
    m.prompts.push(args[args.indexOf("-p") + 1] ?? "");
    for (const [rel, text] of Object.entries(t.files ?? {})) m.files[`${DIR}/.staging/${runId}/${rel}`] = text;
    if (t.dirty) m.dirty = t.dirty;
    if (t.result !== null) {
      o.onStdout(event({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.4, result: "Written.", ...t.result }));
    }
    return 0;
  };
  return m;
}

async function run(m: FakeMachine, featureArg?: string, ask?: Ask) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await continueFeature({ sys: m, masRoot: ROOT, config: CONFIG }, { out: (l) => out.push(l), err: (l) => err.push(l) }, ask, { feature: featureArg });
  return { code, stdout: out.join("\n"), stderr: err.join("\n"), state: parseState(m.files[`${DIR}/state.yaml`] ?? "") };
}

test("Intake runs, its outputs move into the feature folder, and the feature stops at Clarify", async () => {
  const m = feature([{ files: GOOD }]);
  const r = await run(m);
  assert.equal(r.code, 1, "Clarify needs a terminal, which this test has not");
  assert.equal(m.files[`${DIR}/brief.md`], BRIEF);
  assert.equal(m.files[`${DIR}/lessons/architect-intake.md`], LESSONS);
  assert.equal(m.files[`${STAGING}/brief.md`], undefined, "staging is cleaned up");
  assert.equal(r.state.current, "clarify");
  assert.equal(r.state.status, "stopped");
  assert.equal(r.state.spent_usd, 0.4);
  assert.deepEqual(r.state.history, [{ phase: "intake", run: "intake-r1", result: "done", at: "2026-11-02T09:30Z" }]);
  assert.equal(m.files[`${DIR}/costs.log`], "2026-11-02T09:30Z\tintake\tintake-r1\tarchitect\topus-5.5\t0.4000\n");
  assert.equal(m.commits[0], `mas(${F}): intake done`);
  assert.match(r.stdout, /clarify is an interactive session and needs a terminal/);
  assert.match(r.stdout, /MCP servers not set up yet \(tools\/mcp\.json\): kb-search, docs/);
  assert.equal(m.files[`${DIR}/runs/.lock`], undefined, "lock released");
  assert.match(m.files[`${DIR}/runs/intake-r1/prompt.md`] ?? "", /# Role: architect[\s\S]*# Phase: Intake/);
  const args = m.spawned[0]?.args ?? [];
  assert.equal(args[args.indexOf("--model") + 1], "claude-opus-5-5");
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob,Write,Edit");
  assert.equal(m.spawned[0]?.cwd, P);
});

test("invalid output: the same session is resumed with the problems, then accepted", async () => {
  const m = feature([{ files: { ...GOOD, "brief.md": BRIEF.replace("## Open questions\n1. Link lifetime?\n", "") } }, { files: GOOD }]);
  const r = await run(m);
  assert.equal(r.state.current, "clarify", r.stderr);
  const second = m.spawned[1]?.args ?? [];
  assert.equal(second[second.indexOf("--resume") + 1], "00000000-0000-4000-8000-000000000001");
  assert.match(second[second.indexOf("-p") + 1] ?? "", /brief\.md: missing section "## Open questions"/);
  assert.equal(r.state.phase_counters.format_fixes, 0, "reset after the phase");
  assert.equal(r.state.spent_usd, 0.8);
});

test("invalid output after the format-fix limit stops the feature", async () => {
  const bad = { files: { "brief.md": "# nothing" } };
  const m = feature([bad, bad, bad]);
  const r = await run(m);
  assert.equal(r.code, 1);
  assert.equal(m.spawned.length, 1 + CONFIG.limits.format_fixes);
  assert.equal(r.state.status, "stopped");
  assert.equal(r.state.current, "intake");
  assert.equal(r.state.history.at(-1)?.result, "format");
  assert.match(r.stdout, /still invalid after 2 fixes/);
});

test("changes outside staging are reverted and the agent is told", async () => {
  const m = feature([{ files: GOOD, dirty: " M server/auth.ts\n?? notes.md" }, {}]);
  m.files[`${P}/notes.md`] = "agent notes";
  const r = await run(m);
  assert.equal(r.state.current, "clarify", r.stderr);
  assert.ok(m.calls.includes(`$ git -C ${P} restore --source=HEAD --staged --worktree -- server/auth.ts`));
  assert.equal(m.files[`${P}/notes.md`], undefined, "the agent's new file is removed");
  const second = m.spawned[1]?.args ?? [];
  assert.match(second[second.indexOf("-p") + 1] ?? "", /files you may not change; they were reverted:\n {2} M server\/auth\.ts\n {2}\?\? notes\.md/);
});

test("a blocked launch pauses without retrying and keeps the wrapper's message", async () => {
  const m = feature([{ blocked: true }]);
  const r = await run(m);
  assert.equal(r.code, 1);
  assert.equal(m.spawned.length, 1);
  assert.equal(r.state.status, "paused");
  assert.match(r.stdout, /launch was blocked[\s\S]*kill switch/);
  assert.equal(r.state.history.at(-1)?.result, "blocked");
});

test("a crash gets one new session; a second crash stops", async () => {
  let m = feature([{ result: null }, { files: GOOD }]);
  let r = await run(m);
  assert.equal(r.state.current, "clarify", r.stderr);
  const second = m.spawned[1]?.args ?? [];
  assert.equal(second[second.indexOf("--session-id") + 1], "00000000-0000-4000-8000-000000000002");

  m = feature([{ result: { subtype: "error_during_execution", is_error: true } }, { result: null }]);
  r = await run(m);
  assert.equal(r.code, 1);
  assert.equal(r.state.history.at(-1)?.result, "crashed");
});

test("a refusal is retried once in a new session", async () => {
  const m = feature([{ result: { stop_reason: "refusal" } }, { result: { stop_reason: "refusal" } }]);
  const r = await run(m);
  assert.equal(r.code, 1);
  assert.equal(m.spawned.length, 2);
  assert.match(r.stdout, /refused intake again/);
});

test("a spent budget pauses before any run; the run is capped at what is left", async () => {
  let m = feature([], { spent_usd: 5 });
  let r = await run(m);
  assert.equal(r.code, 0);
  assert.equal(m.spawned.length, 0);
  assert.equal(r.state.status, "paused");

  m = feature([{ files: GOOD }], { spent_usd: 4.2 });
  r = await run(m);
  const args = m.spawned[0]?.args ?? [];
  assert.equal(args[args.indexOf("--max-budget-usd") + 1], "0.80");
  assert.match(r.stdout, /92% of the feature budget is spent/);
});

test("a BLOCKER keeps the outputs and waits for an answer", async () => {
  const m = feature([{ files: { ...GOOD, "brief.md": `${BRIEF}\n## BLOCKER\nNo server code in the repo. Options: A, B.\n` } }]);
  const r = await run(m);
  assert.equal(r.code, 0);
  assert.equal(r.state.status, "waiting_answer");
  assert.equal(r.state.current, "intake");
  assert.ok(m.files[`${DIR}/brief.md`]);
  assert.match(r.stdout, /BLOCKER in intake:\n {2}No server code/);
});

test("another running mas holds the lock; a stale lock is taken over", async () => {
  let m = feature([]);
  m.files[`${DIR}/runs/.lock`] = "999\n";
  m.running.add(999);
  let r = await run(m);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /another mas \(pid 999\)/);

  m = feature([{ files: GOOD }]);
  m.files[`${DIR}/runs/.lock`] = "999\n";
  r = await run(m);
  assert.equal(r.state.current, "clarify", r.stderr);
});

test("picks the feature from the branch, or switches to the named one when the tree is clean", async () => {
  let m = feature([]);
  m.execs[`git -C ${P} branch --show-current`] = ok("main\n");
  assert.match((await run(m)).stderr, /not on a feature branch/);

  m = feature([{ files: GOOD }]);
  m.execs[`git -C ${P} branch --show-current`] = ok("main\n");
  m.execs[`git -C ${P} switch -q feat/${F}`] = ok();
  const r = await run(m, F);
  assert.equal(r.state.current, "clarify", r.stderr);
  assert.match(r.stdout, /Switched to feat\/0001-reset/);

  m = feature([]);
  m.execs[`git -C ${P} branch --show-current`] = ok("main\n");
  m.dirty = " M x";
  assert.match((await run(m, F)).stderr, /not clean; can't switch/);
});

test("a dirty tree before a phase stops without running", async () => {
  const m = feature([]);
  m.dirty = " M server/auth.ts";
  const r = await run(m);
  assert.equal(r.code, 1);
  assert.equal(m.spawned.length, 0);
  assert.match(r.stdout, /not clean before intake/);
});

test("waiting features and done features are not run", async () => {
  assert.match((await run(feature([], { status: "waiting_approval" }))).stderr, /waiting for your approval of intake: mas approve/);
  assert.match((await run(feature([], { status: "done" }))).stdout, /is done/);
});

// ---- Clarify (interactive), approvals ------------------------------------------------------

const REQUIREMENTS = `# Requirements: reset

## Goal
Users who forgot their password get back in.

## Requirements
### REQUIREMENTS-1 · Reset link
A reset link is emailed.
Acceptance criteria:
- the link works once

## Out of scope
SMS.

## Constraints
None.

## Non-functional needs
None beyond the project's defaults.

## Decisions
Link valid 30 minutes.
`;
const CLARIFY_STAGING = `${DIR}/.staging/clarify-r1`;
const USAGE = { input_tokens: 10, output_tokens: 1000, cache_read_input_tokens: 100_000, cache_creation: { ephemeral_5m_input_tokens: 20_000, ephemeral_1h_input_tokens: 0 } };
/** opus-5.5 at $4 / $20: (10 + 20000×1.25 + 100000×0.1) × 4 + 1000 × 20, per 1M. */
const USAGE_USD = ((10 + 25_000 + 10_000) * 4 + 1000 * 20) / 1_000_000;

interface Session {
  files?: Record<string, string>;
  dirty?: string;
  /** Write a transcript (false = Claude never started). */
  transcript?: boolean;
}

/** A feature waiting at Clarify, with scripted interactive sessions. */
function atClarify(sessions: Session[], state: Partial<State> = {}) {
  const m = feature([], { current: "clarify", history: [{ phase: "intake", run: "intake-r1", result: "done", at: "2026-11-02T09:30Z" }], ...state });
  m.files[`${DIR}/brief.md`] = BRIEF;
  const queue = [...sessions];
  m.onInteractive = async (_cmd, args) => {
    const t = queue.shift();
    assert.ok(t, "more sessions than expected");
    const id = args[args.indexOf(args.includes("--resume") ? "--resume" : "--session-id") + 1] as string;
    const staging = [...new Set(Object.keys(m.stats).filter((k) => k.includes("/.staging/clarify-r")).map((k) => k.replace(/\/lessons$/, "")))][0] ?? CLARIFY_STAGING;
    for (const [rel, text] of Object.entries(t.files ?? {})) m.files[`${staging}/${rel}`] = text;
    if (t.dirty) m.dirty = t.dirty;
    if (t.transcript !== false) {
      const line = event({ type: "assistant", message: { id: `msg-${id}`, model: "claude-opus-5-5", usage: USAGE } });
      m.files[`${HOME}/.claude/projects/-Users-me-Code-shop/${id}.jsonl`] = `${line}\n${line}\n`; // streamed twice, counted once
    }
    return 0;
  };
  return m;
}

/** Scripted headless runs for machine `m` (files go to the staging folder named in the prompt). */
function planningAgent(m: FakeMachine & { prompts?: string[] }, turns: Turn[]) {
  const queue = [...turns];
  return async (_cmd: string, args: string[], o: SpawnOptions) => {
    const t = queue.shift();
    assert.ok(t, "more Claude runs than expected");
    const message = args[args.indexOf("-p") + 1] ?? "";
    m.prompts?.push(message);
    const session = args[args.indexOf(args.includes("--resume") ? "--resume" : "--session-id") + 1];
    o.onStdout(event({ type: "system", subtype: "init", session_id: session, model: "m", mcp_servers: [] }));
    const runId = /\.staging\/([^/`\s]+)\//.exec(message)?.[1];
    for (const [rel, text] of Object.entries(t.files ?? {})) m.files[`${DIR}/.staging/${runId}/${rel}`] = text;
    o.onStdout(event({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.1, result: "ok", ...t.result }));
    return 0;
  };
}

const CLARIFY_GOOD = { "requirements.md": REQUIREMENTS, "lessons/clarify.md": LESSONS };
const yes: Ask = async () => "";

async function cmd(m: FakeMachine, fn: "approve" | "reject" | "status", comment?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = { sys: m, masRoot: ROOT, config: CONFIG };
  const sink = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
  const code = fn === "approve" ? await approve(ctx, sink, yes) : fn === "reject" ? await reject(ctx, sink, yes, { comment: comment ?? "" }) : await status(ctx, sink);
  return { code, stdout: out.join("\n"), stderr: err.join("\n"), state: parseState(m.files[`${DIR}/state.yaml`] ?? "") };
}

test("Clarify opens an interactive session with the skills, then waits for approval", async () => {
  const m = atClarify([{ files: CLARIFY_GOOD }]);
  const r = await run(m, undefined, yes);
  assert.equal(r.code, 0, r.stderr);
  const s = m.interactive[0];
  assert.equal(s?.cmd, WRAPPER);
  assert.equal(s?.cwd, P);
  const args = s?.args ?? [];
  assert.equal(args[args.indexOf("--model") + 1], "claude-opus-5-5");
  assert.equal(args[args.indexOf("--plugin-dir") + 1], `${ROOT}/skills`);
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob,Write,Edit,Skill,Agent");
  assert.ok(!args.includes("-p"), "a real interactive session");
  assert.match(args[args.indexOf("--append-system-prompt") + 1] ?? "", /# Role: Clarify session[\s\S]*# Phase: Clarify[\s\S]*request\.md`\n- `\.agents\/features\/0001-reset\/brief\.md`/);
  assert.match(args.at(-1) ?? "", /^Let's start clarify for 0001-reset/);
  assert.equal(r.state.status, "waiting_approval");
  assert.equal(r.state.current, "clarify");
  assert.equal(m.files[`${DIR}/requirements.md`], REQUIREMENTS);
  assert.equal(r.state.spent_usd, Math.round(USAGE_USD * 10_000) / 10_000);
  assert.match(m.files[`${DIR}/costs.log`] ?? "", /\tclarify\tclarify-r1\tclarify\topus-5\.5\t0\.\d{4}\testimated\n$/);
  assert.match(r.stdout, /ready for your approval: \.agents\/features\/0001-reset\/requirements\.md/);
  assert.ok(m.calls.some((c) => c.includes("osascript")), "you are notified");
});

test("Clarify may update the glossary and ADRs; they are committed with the phase", async () => {
  // The disallowed src/app.ts edit is reverted and the session resumed to tell the agent.
  const m = atClarify([{ files: CLARIFY_GOOD, dirty: "?? GLOSSARY.md\n?? docs/adr/0001-reset-tokens.md\n M src/app.ts" }, {}]);
  const r = await run(m, undefined, yes);
  assert.equal(r.code, 0, r.stderr);
  assert.match(m.interactive[1]?.args.at(-1) ?? "", /reverted:\n {2} M src\/app\.ts$/m);
  assert.doesNotMatch(m.interactive[1]?.args.at(-1) ?? "", /GLOSSARY/);
  assert.ok(m.calls.includes(`$ git -C ${P} restore --source=HEAD --staged --worktree -- src/app.ts`));
  assert.ok(m.calls.some((c) => c === `$ git -C ${P} add -A -- ${REL} GLOSSARY.md docs/adr/0001-reset-tokens.md`));
});

test("incomplete Clarify output: resume the session on yes, stop on no", async () => {
  let m = atClarify([{ files: { "requirements.md": "# nope" } }, { files: CLARIFY_GOOD }]);
  let r = await run(m, undefined, yes);
  assert.equal(r.state.status, "waiting_approval", r.stderr);
  const second = m.interactive[1]?.args ?? [];
  assert.equal(second[second.indexOf("--resume") + 1], m.interactive[0]?.args[m.interactive[0].args.indexOf("--session-id") + 1]);
  assert.match(second.at(-1) ?? "", /requirements\.md: missing section "## Goal"/);

  m = atClarify([{ files: { "requirements.md": "# nope" } }]);
  r = await run(m, undefined, async () => "n");
  assert.equal(r.code, 0);
  assert.equal(r.state.status, "stopped");
  assert.equal(r.state.history.at(-1)?.result, "unfinished");
});

test("a Clarify session that never started is a blocked launch", async () => {
  const m = atClarify([{ transcript: false }]);
  const r = await run(m, undefined, yes);
  assert.equal(r.code, 1);
  assert.equal(r.state.status, "paused");
  assert.match(r.stdout, /session didn't start/);
});

const PLAN = `# Plan: reset

## Architecture decisions
Token table in Postgres.

## Track ownership
\`\`\`yaml tracks
be: ["server/**"]
\`\`\`

## Tasks
### TASKS-1 · Reset endpoint
Track: be · Complexity: standard — one module
Covers: REQUIREMENTS-1
Add POST /reset.

## Order and dependencies
TASKS-1 alone.
`;
const PLAN_GOOD = { "plan.md": PLAN, "lessons/architect-planning.md": LESSONS };

test("approve moves on and the workflow continues by itself", async () => {
  const m = atClarify([], { status: "waiting_approval" });
  m.onSpawn = planningAgent(m, [{ files: PLAN_GOOD }]);
  m.files[`${DIR}/requirements.md`] = REQUIREMENTS;
  const r = await cmd(m, "approve");
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.state.history.some((h) => h.phase === "clarify" && h.result === "approved"));
  assert.ok(m.commits.includes(`mas(${F}): clarify approved`));
  assert.equal(r.state.current, "implementation");
  assert.equal(m.files[`${DIR}/plan.md`], PLAN);
  assert.match(r.stdout, /implementation can't run yet/);
});

test("reject keeps the old version, records your comment and runs Clarify again with both", async () => {
  const m = atClarify([{ files: CLARIFY_GOOD }], { status: "waiting_approval" });
  m.files[`${DIR}/requirements.md`] = REQUIREMENTS;
  const r = await cmd(m, "reject", "add a 30-min link expiry");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(m.files[`${DIR}/history/requirements.v1.md`], REQUIREMENTS);
  assert.match(m.files[`${DIR}/reports/user-rejections.md`] ?? "", /## USER_REJECTION-001 · major · open\nPhase: clarify · rejected version: history\/requirements\.v1\.md\n\nadd a 30-min link expiry\n$/);
  assert.equal(r.state.rejections.requirements, 1);
  assert.ok(m.commits.includes(`mas(${F}): clarify rejected (USER_REJECTION-001)`));
  const system = m.interactive[0]?.args[m.interactive[0].args.indexOf("--append-system-prompt") + 1] ?? "";
  assert.match(system, /history\/requirements\.v1\.md/);
  assert.match(system, /reports\/user-rejections\.md/);
  assert.equal(r.state.status, "waiting_approval");

  m.onSpawn = planningAgent(m, [{ files: PLAN_GOOD }]);
  const approved = await cmd(m, "approve");
  assert.match(m.files[`${DIR}/reports/user-rejections.md`] ?? "", /USER_REJECTION-001 · major · verified/);
  assert.equal(approved.state.current, "implementation");
});

test("reject needs a comment, a waiting feature and stays within the limit", async () => {
  let m = atClarify([], { status: "waiting_approval" });
  assert.match((await cmd(m, "reject", " ")).stderr, /say what to change/);
  m = atClarify([], { status: "stopped" });
  assert.match((await cmd(m, "reject", "x")).stderr, /not waiting for an approval/);
  m = atClarify([], { status: "waiting_approval", rejections: { requirements: 3, design_plan: 0, acceptance: 0 } });
  assert.match((await cmd(m, "reject", "x")).stderr, /already rejected 3 times \(limit 3\)/);
});

test("pause_after phases wait for approval too", async () => {
  const m = feature([{ files: GOOD }]);
  m.files[`${P}/.agents/project.yaml`] += "pause_after: [intake]\n";
  const r = await run(m);
  assert.equal(r.state.status, "waiting_approval");
  assert.equal(r.state.current, "intake");
});

test("status shows phases, spending and the next step", async () => {
  const m = atClarify([], { status: "waiting_approval", spent_usd: 1.5 });
  const r = await cmd(m, "status");
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^0001-reset · feat\/0001-reset · waiting approval\nbudget: \$1\.50 of \$5/);
  assert.match(r.stdout, /✓ intake\n {2}▶ clarify {2}← waiting approval\n {2}– design\n {2}· planning/);
  assert.match(r.stdout, /Next: mas approve, or mas reject/);
});

test("session args: real session, skills plugin, resume", () => {
  const base = { model: "opus-5.5", effort: "high", system: "S", message: "M", sessionId: "id", resume: false, pluginDir: "/mas/skills", name: "n" } as const;
  const a = sessionArgs(CONFIG, base);
  assert.equal(a.at(-1), "M");
  assert.equal(a[a.indexOf("--session-id") + 1], "id");
  assert.ok(!a.includes("-p") && !a.includes("--output-format"));
  const b = sessionArgs(CONFIG, { ...base, resume: true });
  assert.equal(b[b.indexOf("--resume") + 1], "id");
});

test("cost estimate: cache multipliers, sub-agent transcripts, unknown models", async () => {
  assert.equal(messageCost(USAGE, CONFIG.prices["opus-5.5"]), USAGE_USD);
  const m = healthyMachine();
  const dir = `${HOME}/.claude/projects/-p`;
  const msg = (id: string, model: string) => event({ type: "assistant", message: { id, model, usage: { input_tokens: 1_000_000, output_tokens: 0 } } });
  m.files[`${dir}/s1.jsonl`] = `${msg("a", "claude-opus-5-5")}\n${msg("a", "claude-opus-5-5")}\n{"type":"assistant","partial`;
  m.files[`${dir}/s1/subagents/agent-1.jsonl`] = `${msg("b", "claude-sonnet-5-5")}\n${msg("c", "claude-haiku-5-5")}\n`;
  const e = await estimateSessionCost(m, CONFIG, "s1", "opus-5.5");
  assert.deepEqual(e, { usd: 4 + 2 + 4, found: true, unpriced: ["claude-haiku-5-5"] });
  assert.equal((await estimateSessionCost(m, CONFIG, "nope", "opus-5.5")).found, false);
});

test("git status -z parsing: renames, untracked, staged new files", () => {
  assert.deepEqual(parseStatusZ(" M a.ts\0?? b c.md\0R  new.ts\0old.ts\0A  added.ts\0"), [
    { status: " M", path: "a.ts", untracked: false },
    { status: "??", path: "b c.md", untracked: true },
    { status: "R ", path: "new.ts", untracked: false, from: "old.ts" },
    { status: "A ", path: "added.ts", untracked: true },
  ]);
});

// ---- Design, Planning with contributors ---------------------------------------------------

const TEST_PLAN = "# Test plan\n\n## Approach\nE2E.\n\n## Test cases\n### TEST_CASES-1 · link works once\nVerifies: REQUIREMENTS-1\nSteps: use twice · Expected: second fails\n";
const SECURITY = "# Security\n\n## Threats\nToken guessing.\n\n## Security requirements\n### SECURITY_REQUIREMENTS-1 · Random tokens\n128-bit · Why: guessing · Check: review\n";
const MERGED = PLAN.replace("Covers: REQUIREMENTS-1", "Covers: REQUIREMENTS-1, TEST_CASES-1, SECURITY_REQUIREMENTS-1");

/** A feature at Planning with Testing and Security audit picked, so QA and Security contribute. */
function atPlanning(turns: Turn[]) {
  const m = feature([], {
    current: "planning",
    phases: ["intake", "clarify", "planning", "implementation", "testing", "security_audit", "acceptance", "publish", "save_kb"],
    skipped: ["design", "reviewing", "deploy"],
  });
  m.files[`${DIR}/brief.md`] = BRIEF;
  m.files[`${DIR}/requirements.md`] = REQUIREMENTS;
  m.onSpawn = planningAgent(m, turns);
  return m;
}

test("Planning: draft, then QA and Security contribute, then the architect merges in the draft's session", async () => {
  const m = atPlanning([
    { files: PLAN_GOOD },
    { files: { "contrib/security.md": SECURITY, "lessons/security-planning.md": LESSONS } },
    { files: { "contrib/test-plan.md": TEST_PLAN, "lessons/qa-planning.md": LESSONS } },
    { files: { "plan.md": MERGED } },
  ]);
  const r = await run(m);
  assert.equal(r.state.current, "implementation", r.stdout + r.stderr);
  const roles = m.spawned.map((s) => s.args[s.args.indexOf("--model") + 1]);
  assert.deepEqual(roles, ["claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5", "claude-opus-5-5"]);
  // Contributors read the staged draft; config order is security, qa, ux, devops.
  assert.match(m.prompts[1] ?? "", /step: \*\*contribute\*\* · your role: \*\*security\*\*[\s\S]*\.staging\/planning-r1\/plan\.md/);
  assert.match(m.prompts[2] ?? "", /your role: \*\*qa\*\*/);
  // The merge resumes the draft session.
  const draftSession = m.spawned[0]?.args[m.spawned[0].args.indexOf("--session-id") + 1];
  const merge = m.spawned[3]?.args ?? [];
  assert.equal(merge[merge.indexOf("--resume") + 1], draftSession);
  assert.match(m.prompts[3] ?? "", /^Step: merge\. The contributions are written:\n- .*contrib\/security\.md\n- .*contrib\/test-plan\.md/);
  for (const file of ["plan.md", "contrib/security.md", "contrib/test-plan.md", "lessons/architect-planning.md", "lessons/qa-planning.md", "lessons/security-planning.md"]) {
    assert.ok(m.files[`${DIR}/${file}`], `${file} moved into the feature folder`);
  }
  assert.equal(m.files[`${DIR}/plan.md`], MERGED);
  assert.ok(m.files[`${DIR}/runs/planning-r1/draft/prompt.md`]);
  assert.match(m.files[`${DIR}/costs.log`] ?? "", /\tplanning-r1\/qa\tqa\t/);
});

test("Planning: an uncovered contributed ID sends the merge back, in the same session", async () => {
  const m = atPlanning([
    { files: PLAN_GOOD },
    { files: { "contrib/security.md": SECURITY, "lessons/security-planning.md": LESSONS } },
    { files: { "contrib/test-plan.md": TEST_PLAN, "lessons/qa-planning.md": LESSONS } },
    { files: { "plan.md": PLAN } }, // merge forgot the contributions
    { files: { "plan.md": MERGED } },
  ]);
  const r = await run(m);
  assert.equal(r.state.current, "implementation", r.stdout);
  assert.match(m.prompts[4] ?? "", /SECURITY_REQUIREMENTS-1 is neither covered[\s\S]*TEST_CASES-1 is neither covered/);
  const fix = m.spawned[4]?.args ?? [];
  assert.equal(fix[fix.indexOf("--resume") + 1], m.spawned[0]?.args[m.spawned[0].args.indexOf("--session-id") + 1]);
});

test("Planning: a contribution that defines no IDs is sent back to its contributor", async () => {
  const m = atPlanning([
    { files: PLAN_GOOD },
    { files: { "contrib/security.md": "# S\n\n## Threats\nx\n\n## Security requirements\nnone\n", "lessons/security-planning.md": LESSONS } },
    { files: { "contrib/security.md": SECURITY } },
    { files: { "contrib/test-plan.md": TEST_PLAN, "lessons/qa-planning.md": LESSONS } },
    { files: { "plan.md": MERGED } },
  ]);
  const r = await run(m);
  assert.equal(r.state.current, "implementation", r.stdout);
  assert.match(m.prompts[2] ?? "", /contrib\/security\.md: defines no SECURITY_REQUIREMENTS/);
});

test("Planning without contributors is a single run; the plan checks still apply", async () => {
  const m = feature([], { current: "planning" });
  m.files[`${DIR}/requirements.md`] = REQUIREMENTS;
  m.onSpawn = planningAgent(m, [{ files: { ...PLAN_GOOD, "plan.md": PLAN.replace("Covers: REQUIREMENTS-1", "Covers: REQUIREMENTS-2") } }, { files: PLAN_GOOD }]);
  const r = await run(m);
  assert.equal(r.state.current, "implementation", r.stdout);
  assert.equal(m.spawned.length, 2);
  assert.match(m.prompts[1] ?? "", /REQUIREMENTS-1 is not covered by any task/);
  assert.ok(m.files[`${DIR}/runs/planning-r1/prompt.md`], "single run logs at the run folder");
});

test("Design runs headless as UX, and Planning then gets design.md", async () => {
  const DESIGN = "# D\n\n## Users and goals\nx\n\n## Flows\nx\n\n## Screens and states\nx\n\n## Wireframes\nx\n\n## Accessibility\nx\n";
  const m = feature([], {
    current: "design",
    phases: ["intake", "clarify", "design", "planning", "implementation", "acceptance", "publish", "save_kb"],
    skipped: ["testing", "reviewing", "security_audit", "deploy"],
  });
  m.files[`${DIR}/requirements.md`] = REQUIREMENTS;
  m.onSpawn = planningAgent(m, [
    { files: { "design.md": DESIGN, "lessons/ux-design.md": LESSONS } },
    { files: PLAN_GOOD },
    { files: { "contrib/ux.md": "# N\n\n## Notes\nNothing to add.\n", "lessons/ux-planning.md": LESSONS } },
    { files: { "plan.md": PLAN } },
  ]);
  const r = await run(m);
  assert.equal(r.state.current, "implementation", r.stdout + r.stderr);
  assert.equal(m.spawned[0]?.args[m.spawned[0].args.indexOf("--model") + 1], "claude-sonnet-5-5");
  assert.match(m.prompts[1] ?? "", /\.agents\/features\/0001-reset\/design\.md/);
  assert.match(m.prompts[2] ?? "", /your role: \*\*ux\*\*/);
  assert.ok(m.files[`${DIR}/contrib/ux.md`]);
});
