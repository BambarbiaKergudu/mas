import { test } from "node:test";
import assert from "node:assert/strict";
import { checkContribution, checkPlan, parseTasks, parseTrackBlock } from "./planning.js";

const REQS = "## Requirements\n### REQUIREMENTS-1 · Link\nx\n### REQUIREMENTS-2 · Expiry\ny\n";

const plan = (tasks: string, extra = "") => `# Plan

## Architecture decisions
x

## API contract
POST /reset {email} → 204

## Track ownership
\`\`\`yaml tracks
fe: ["client/**"]
be: ["server/**"]
\`\`\`

## Tasks
${tasks}

## Order and dependencies
x
${extra}`;

const T1 = "### TASKS-1 · Endpoint\nTrack: be · Complexity: standard — one module\nCovers: REQUIREMENTS-1, REQUIREMENTS-2\nDo it.\n";
const T2 = "### TASKS-2 · Form\nTrack: fe · Complexity: trivial - a form\nCovers: REQUIREMENTS-1, TEST_CASES-1\nDo it.\n";
const TESTS = { file: "contrib/test-plan.md", ids: "TEST_CASES", text: "### TEST_CASES-1 · ok\nVerifies: REQUIREMENTS-1\n\n### TEST_CASES-2 · expiry\nVerifies: REQUIREMENTS-2\n" };

test("tasks: id, title, track, complexity, reason and covered IDs (— or - as separator)", () => {
  assert.deepEqual(parseTasks(plan(T1 + T2)), [
    { id: "TASKS-1", title: "Endpoint", track: "be", complexity: "standard", reason: "one module", covers: ["REQUIREMENTS-1", "REQUIREMENTS-2"] },
    { id: "TASKS-2", title: "Form", track: "fe", complexity: "trivial", reason: "a form", covers: ["REQUIREMENTS-1", "TEST_CASES-1"] },
  ]);
});

test("tasks inside HTML comments (the template's example) don't count", () => {
  assert.deepEqual(parseTasks(`<!--\n${T1}-->`), []);
});

test("a good plan passes", () => {
  assert.deepEqual(checkPlan(plan(T1 + T2.replace(", TEST_CASES-1", "")), REQS, [], ["fe", "be"]), []);
});

test("uncovered requirements and contributed IDs are named; Not covered with a reason excuses", () => {
  const onlyFirst = "### TASKS-1 · E\nTrack: be · Complexity: standard — x\nCovers: REQUIREMENTS-1\n";
  assert.deepEqual(checkPlan(plan(onlyFirst), REQS, [TESTS], ["fe", "be"]), [
    "plan.md: REQUIREMENTS-2 is not covered by any task",
    'plan.md: TEST_CASES-1 is neither covered by a task nor listed under "## Not covered" with a reason',
    'plan.md: TEST_CASES-2 is neither covered by a task nor listed under "## Not covered" with a reason',
  ]);
  const excused = plan(T1 + T2, "\n## Not covered\n- TEST_CASES-2: manual check only\n");
  assert.deepEqual(checkPlan(excused, REQS, [TESTS], ["fe", "be"]), []);
});

test("task fields: track of this feature, known complexity, reason, Covers with known IDs", () => {
  const bad = "### TASKS-1 · E\nTrack: mobile · Complexity: huge — x\nCovers: REQUIREMENTS-1, REQUIREMENTS-2, REQUIREMENTS-9\n### TASKS-3 · F\nno fields\n";
  assert.deepEqual(checkPlan(plan(bad), REQS, [], ["fe", "be"]), [
    "plan.md: IDs must be numbered 1…2 without gaps (found TASKS-1, TASKS-3)",
    "plan.md: TASKS-1 has track 'mobile'; this feature's tracks are fe, be",
    "plan.md: TASKS-1 has complexity 'huge'; use one of trivial, standard, complex, critical",
    "plan.md: TASKS-1 covers REQUIREMENTS-9, which no input defines",
    'plan.md: TASKS-3 needs a line "Track: <track> · Complexity: <level> — <reason>"',
    'plan.md: TASKS-3 needs a "Covers:" line with the IDs it implements',
  ]);
  assert.deepEqual(checkPlan("# Plan\n", REQS, [], ["be"]), ["plan.md: no tasks (### TASKS-1 · …)"]);
});

test("the tracks block lists exactly the feature's tracks; the API contract is needed for two tracks", () => {
  const oneTrack = plan(T1).replace('fe: ["client/**"]\n', "").replace(/## API contract\n.*\n/, "");
  assert.deepEqual(checkPlan(oneTrack, REQS, [], ["be"]), []);
  assert.deepEqual(checkPlan(oneTrack, REQS, [], ["fe", "be"]), [
    "plan.md: the tracks block must list exactly fe, be (found be)",
    '"## API contract" is required when both FE and BE tracks run'.replace(/^/, "plan.md: "),
  ]);
  assert.match(parseTrackBlock("no block").problem ?? "", /exactly one ```yaml tracks block/);
  assert.match(parseTrackBlock("```yaml tracks\nbe: [\n```\n").problem ?? "", /not valid YAML/);
  assert.match(checkPlan(plan(T1 + T2).replace('be: ["server/**"]', "be: []"), REQS, [], ["fe", "be"]).join(), /track 'be' in the tracks block needs a list of folder globs/);
});

test("contributions: ID files need IDs numbered without gaps; test cases verify known requirements", () => {
  assert.deepEqual(checkContribution(TESTS, REQS), []);
  assert.deepEqual(checkContribution({ ...TESTS, text: "nothing" }, REQS), ["contrib/test-plan.md: defines no TEST_CASES (### TEST_CASES-1 · …)"]);
  assert.deepEqual(checkContribution({ ...TESTS, text: "### TEST_CASES-1 · a\nVerifies: REQUIREMENTS-7\n### TEST_CASES-3 · b\nno line\n" }, REQS), [
    "contrib/test-plan.md: IDs must be numbered 1…2 without gaps (found TEST_CASES-1, TEST_CASES-3)",
    "contrib/test-plan.md: TEST_CASES-1 verifies REQUIREMENTS-7, which is not in requirements.md",
    'contrib/test-plan.md: TEST_CASES-3 has no "Verifies: REQUIREMENTS-…" line',
  ]);
  assert.deepEqual(checkContribution({ file: "contrib/ux.md", text: "anything" }, REQS), []);
});
