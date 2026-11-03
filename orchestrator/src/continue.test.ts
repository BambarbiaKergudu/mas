import { test } from "node:test";
import assert from "node:assert/strict";
import { continueFeature } from "./continue.js";
import { parseState, renderState, type State } from "./state.js";
import type { SpawnOptions } from "./sys.js";
import { CONFIG, ROOT, event, healthyMachine, masFiles, type FakeMachine } from "./testing.js";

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
  const m: FakeMachine & { dirty: string; commits: string[] } = Object.assign(healthyMachine(), { dirty: "", commits: [] as string[] });
  Object.assign(m.files, masFiles());
  m.cwd = P;
  m.files[`${P}/.agents/project.yaml`] = `version: 1\nbase_branch: main\nchecks: npm run verify\ntests: ["tests/**"]\ntracks:\n  be: ["server/**"]\ngithub: { repo: me/shop }\n`;
  m.files[`${DIR}/state.yaml`] = renderState({ ...STATE, ...state });
  m.files[`${DIR}/request.md`] = "# Request: reset\n\nReset password by email.\n";
  Object.assign(m.execs, {
    [`git -C ${P} rev-parse --show-toplevel`]: ok(`${P}\n`),
    [`git -C ${P} branch --show-current`]: ok(`feat/${F}\n`),
    [`git -C ${ROOT} describe --always --dirty --abbrev=7`]: ok("38ec5ff\n"),
    [`git -C ${P} add -- ${REL}`]: ok(),
    [`git -C ${P} diff --cached --quiet -- ${REL}`]: { code: 1, stdout: "", stderr: "" },
    [`git -C ${P} clean -fdq -- :/`]: ok(),
  });
  m.onExec = (line) => {
    if (line === `git -C ${P} status --porcelain`) return ok(m.dirty);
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
    for (const [rel, text] of Object.entries(t.files ?? {})) m.files[`${STAGING}/${rel}`] = text;
    if (t.dirty) m.dirty = t.dirty;
    if (t.result !== null) {
      o.onStdout(event({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.4, result: "Written.", ...t.result }));
    }
    return 0;
  };
  return m;
}

async function run(m: FakeMachine, featureArg?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await continueFeature({ sys: m, masRoot: ROOT, config: CONFIG }, { out: (l) => out.push(l), err: (l) => err.push(l) }, { feature: featureArg });
  return { code, stdout: out.join("\n"), stderr: err.join("\n"), state: parseState(m.files[`${DIR}/state.yaml`] ?? "") };
}

test("Intake runs, its outputs move into the feature folder, and the feature stops at Clarify", async () => {
  const m = feature([{ files: GOOD }]);
  const r = await run(m);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(m.files[`${DIR}/brief.md`], BRIEF);
  assert.equal(m.files[`${DIR}/lessons/architect-intake.md`], LESSONS);
  assert.equal(m.files[`${STAGING}/brief.md`], undefined, "staging is cleaned up");
  assert.equal(r.state.current, "clarify");
  assert.equal(r.state.status, "stopped");
  assert.equal(r.state.spent_usd, 0.4);
  assert.deepEqual(r.state.history, [{ phase: "intake", run: "intake-r1", result: "done", at: "2026-11-02T09:30Z" }]);
  assert.equal(m.files[`${DIR}/costs.log`], "2026-11-02T09:30Z\tintake\tintake-r1\tarchitect\topus-5.5\t0.4000\n");
  assert.equal(m.commits[0], `mas(${F}): intake done`);
  assert.match(r.stdout, /clarify can't run yet/);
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
  assert.equal(r.code, 0, r.stderr);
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
  const r = await run(m);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(m.calls.includes(`$ git -C ${P} restore --source=HEAD --staged --worktree -- :/`));
  assert.ok(m.calls.includes(`$ git -C ${P} clean -fdq -- :/`));
  const second = m.spawned[1]?.args ?? [];
  assert.match(second[second.indexOf("-p") + 1] ?? "", /outside your staging folder; they were reverted:\n {2} M server\/auth\.ts\n {2}\?\? notes\.md/);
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
  assert.equal(r.code, 0, r.stderr);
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
  assert.equal(r.code, 0, r.stderr);
});

test("picks the feature from the branch, or switches to the named one when the tree is clean", async () => {
  let m = feature([]);
  m.execs[`git -C ${P} branch --show-current`] = ok("main\n");
  assert.match((await run(m)).stderr, /not on a feature branch/);

  m = feature([{ files: GOOD }]);
  m.execs[`git -C ${P} branch --show-current`] = ok("main\n");
  m.execs[`git -C ${P} switch -q feat/${F}`] = ok();
  const r = await run(m, F);
  assert.equal(r.code, 0, r.stderr);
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
  assert.match((await run(feature([], { status: "waiting_approval" }))).stderr, /waiting for you/);
  assert.match((await run(feature([], { status: "done" }))).stdout, /is done/);
});
