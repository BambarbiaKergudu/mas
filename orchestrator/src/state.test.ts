import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigError } from "./config.js";
import { loadState, parseState, renderState, type State } from "./state.js";
import { healthyMachine } from "./testing.js";

const STATE: State = {
  feature: "0002-password-reset",
  mas_version: "3f2a91c",
  created: "2026-11-02T09:30",
  base_branch: "main",
  branch: "feat/0002-password-reset",
  mode: "auto",
  phases: ["intake", "clarify", "planning", "implementation", "testing", "acceptance", "publish", "save_kb"],
  skipped: ["design", "reviewing", "security_audit", "deploy"],
  tracks: ["fe", "be"],
  current: "testing",
  status: "running",
  counters: { major_retries: 1, minor_rounds: 0 },
  phase_counters: { format_fixes: 0, blockers: 0, refusals: 0 },
  rejections: { requirements: 1, design_plan: 0, acceptance: 0 },
  budget_usd: 8,
  spent_usd: 3.42,
  history: [{ phase: "testing", run: "test-r1", result: "failed", findings: ["TESTING-001"], at: "2026-10-20T14:02" }],
};

test("state.yaml round-trips", () => {
  assert.deepEqual(parseState(renderState(STATE)), STATE);
});

test("state.yaml reads like CONCEPT.md section 7.2", () => {
  const text = renderState(STATE);
  assert.match(text, /^# Written only by mas/);
  assert.match(text, /^phases: \[ intake, clarify, planning, implementation, testing, acceptance, publish, save_kb \]$/m);
  assert.match(text, /^counters: \{ major_retries: 1, minor_rounds: 0 \}$/m);
  assert.match(text, /^ {2}- \{ phase: testing, run: test-r1, result: failed, findings: \[ TESTING-001 \], at: 2026-10-20T14:02 \}$/m);
});

test("a commit hash that looks like a number stays a string", () => {
  const s = { ...STATE, mas_version: "1234567" };
  assert.equal(parseState(renderState(s)).mas_version, "1234567");
});

test("bad state is reported, not guessed", () => {
  const text = renderState(STATE).replace("status: running", "status: sleeping").replace("current: testing", "current: design");
  assert.throws(() => parseState(text), (e: ConfigError) => {
    assert.match(e.problems.join("\n"), /status: expected one of running/);
    assert.match(e.problems.join("\n"), /current: 'design' is not a picked phase/);
    return true;
  });
});

test("loadState finds the feature folder", async () => {
  const m = healthyMachine();
  assert.equal(await loadState(m, "/p", STATE.feature), null);
  m.files[`/p/.agents/features/${STATE.feature}/state.yaml`] = renderState(STATE);
  assert.deepEqual(await loadState(m, "/p", STATE.feature), STATE);
});
