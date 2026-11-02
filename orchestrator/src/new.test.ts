import { test } from "node:test";
import assert from "node:assert/strict";
import { newFeature, nextFeatureId, parsePhases, phaseWarnings, slugify, type NewOptions } from "./new.js";
import type { Ask } from "./prompt.js";
import { parseState } from "./state.js";
import { CONFIG, ROOT, healthyMachine, type FakeMachine } from "./testing.js";

const P = "/Users/me/Code/shop";
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const PROJECT_YAML = `version: 1
base_branch: main
checks: npm run verify
tests: ["tests/**"]
tracks:
  fe: ["client/**"]
  be: ["server/**"]
github: { repo: me/shop }
budget_usd: 12
`;

/** An initialized project on main with a clean tree and features 0001 (merged) + 0003 (open branch). */
function project(): FakeMachine {
  const m = healthyMachine();
  m.cwd = P;
  m.files[`${P}/.agents/project.yaml`] = PROJECT_YAML;
  Object.assign(m.execs, {
    [`git -C ${P} rev-parse --show-toplevel`]: ok(`${P}\n`),
    [`git -C ${P} status --porcelain`]: ok(""),
    [`git -C ${P} rev-parse --verify --quiet refs/heads/main`]: ok("abc\n"),
    [`git -C ${P} ls-tree --name-only main:.agents/features`]: ok("0001-login\n"),
    [`git -C ${P} for-each-ref --format=%(refname:lstrip=-1) refs/heads/feat/ refs/remotes/origin/feat/`]: ok("0003-cart\n0003-cart\n"),
    [`git -C ${ROOT} describe --always --dirty --abbrev=7`]: ok("38ec5ff\n"),
    [`git -C ${P} branch --show-current`]: ok("main\n"),
    [`git -C ${P} switch -q -c feat/0004-password-reset main`]: ok(),
    [`git -C ${P} add -- .agents/features/0004-password-reset`]: ok(),
    [`git -C ${P} commit -q -m mas: start 0004-password-reset -- .agents/features/0004-password-reset`]: ok(),
  });
  return m;
}

const DIR = `${P}/.agents/features/0004-password-reset`;

async function runNew(m: FakeMachine, opts: Partial<NewOptions>, ask?: Ask) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await newFeature({ sys: m, masRoot: ROOT, config: CONFIG }, { out: (l) => out.push(l), err: (l) => err.push(l) }, ask, {
    name: "password-reset",
    useDefaults: false,
    ...opts,
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

const FLAGS = { phases: "design,testing,reviewing", tracks: "be,fe", budget: "8", request: "Reset password by email." };

test("flags only: creates branch, state.yaml and request.md, and commits them", async () => {
  const m = project();
  const r = await runNew(m, FLAGS);
  assert.equal(r.code, 0, r.stderr);
  const s = parseState(m.files[`${DIR}/state.yaml`] ?? "");
  assert.equal(s.feature, "0004-password-reset");
  assert.equal(s.branch, "feat/0004-password-reset");
  assert.equal(s.mas_version, "38ec5ff");
  assert.equal(s.created, "2026-11-02T09:30Z");
  assert.deepEqual(s.phases, ["intake", "clarify", "design", "planning", "implementation", "testing", "reviewing", "acceptance", "publish", "save_kb"]);
  assert.deepEqual(s.skipped, ["security_audit", "deploy"]);
  assert.deepEqual(s.tracks, ["fe", "be"]);
  assert.equal(s.current, "intake");
  assert.equal(s.status, "stopped");
  assert.equal(s.budget_usd, 8);
  assert.match(m.files[`${DIR}/request.md`] ?? "", /^# Request: password-reset\n[\s\S]*\nReset password by email\.\n$/);
  assert.deepEqual(m.calls.filter((c) => /switch|commit/.test(c)), [
    `$ git -C ${P} switch -q -c feat/0004-password-reset main`,
    `$ git -C ${P} commit -q -m mas: start 0004-password-reset -- .agents/features/0004-password-reset`,
  ]);
  assert.match(r.stdout, /No Security audit/);
  assert.match(r.stdout, /mas continue/);
});

test("interactive: empty answers take the defaults, including the project budget", async () => {
  const m = project();
  const answers = ["Reset password by email.", "", "", ""];
  const asked: string[] = [];
  const r = await runNew(m, {}, async (q) => (asked.push(q), answers.shift() ?? null));
  assert.equal(r.code, 0, r.stderr);
  assert.match(asked[1] ?? "", /^Optional phases \(design, testing, reviewing, security_audit, deploy; - for none\) \[testing, reviewing\]: $/);
  assert.equal(asked[3], "Budget, USD [12]: ");
  const s = parseState(m.files[`${DIR}/state.yaml`] ?? "");
  assert.deepEqual(s.skipped, ["design", "security_audit", "deploy"]);
  assert.equal(s.budget_usd, 12);
});

test("--default takes defaults but still needs the request", async () => {
  let r = await runNew(project(), { useDefaults: true });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--default needs --request/);
  const m = project();
  r = await runNew(m, { useDefaults: true, request: "x" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(parseState(m.files[`${DIR}/state.yaml`] ?? "").tracks, ["fe", "be"]);
});

test("a project with one track doesn't ask for tracks", async () => {
  const m = project();
  m.files[`${P}/.agents/project.yaml`] = PROJECT_YAML.replace('  fe: ["client/**"]\n', "");
  const asked: string[] = [];
  const answers = ["x", "-", ""];
  const r = await runNew(m, {}, async (q) => (asked.push(q), answers.shift() ?? null));
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!asked.some((q) => q.startsWith("Tracks")));
  assert.deepEqual(parseState(m.files[`${DIR}/state.yaml`] ?? "").tracks, ["be"]);
});

test("bad flags stop before anything changes", async () => {
  for (const [opts, msg] of [
    [{ phases: "testing,qa" }, /unknown phase 'qa'/],
    [{ tracks: "mobile" }, /'mobile' is not a track of this project/],
    [{ budget: "lots" }, /enter a positive number/],
  ] as const) {
    const m = project();
    const r = await runNew(m, { ...FLAGS, ...opts });
    assert.equal(r.code, 1);
    assert.match(r.stderr, msg);
    assert.ok(!m.calls.some((c) => c.includes("switch")));
  }
});

test("refuses a dirty tree, a missing project.yaml, a missing base branch", async () => {
  let m = project();
  m.execs[`git -C ${P} status --porcelain`] = ok(" M src/a.ts\n?? notes.txt\n");
  assert.match((await runNew(m, FLAGS)).stderr, /not clean:\n {4} M src\/a\.ts\n {4}\?\? notes\.txt\n {2}Commit or stash first/);

  m = project();
  delete m.files[`${P}/.agents/project.yaml`];
  assert.match((await runNew(m, FLAGS)).stderr, /Run mas init first/);

  m = project();
  m.files[`${P}/.agents/project.yaml`] = PROJECT_YAML.replace("checks: npm run verify\n", "");
  assert.match((await runNew(m, FLAGS)).stderr, /project\.yaml is invalid:\n {2}- missing 'checks'/);

  m = project();
  delete m.execs[`git -C ${P} rev-parse --verify --quiet refs/heads/main`];
  assert.match((await runNew(m, FLAGS)).stderr, /base branch 'main' doesn't exist/);
});

test("without a terminal, missing values are named", async () => {
  const r = await runNew(project(), { request: "x", tracks: "fe" });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Pass --phases, --budget, or --default/);
});

test("a failed commit (e.g. a project hook) undoes everything", async () => {
  const m = project();
  m.execs[`git -C ${P} commit -q -m mas: start 0004-password-reset -- .agents/features/0004-password-reset`] = {
    code: 1, stdout: "", stderr: "lint failed",
  };
  const r = await runNew(m, FLAGS);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /git commit failed, nothing was kept:\n {4}lint failed/);
  assert.equal(m.files[`${DIR}/state.yaml`], undefined);
  assert.deepEqual(m.calls.slice(-3), [
    `$ git -C ${P} reset -q -- .agents/features/0004-password-reset`,
    `$ git -C ${P} switch -q main`,
    `$ git -C ${P} branch -q -D feat/0004-password-reset`,
  ]);
});

test("feature numbers skip past folders and open branches", async () => {
  const m = project();
  assert.equal(await nextFeatureId(m, P, "main"), "0004");
  m.files[`${P}/.agents/features/0009-x/state.yaml`] = "";
  assert.equal(await nextFeatureId(m, P, "main"), "0010");
  const empty = healthyMachine();
  assert.equal(await nextFeatureId(empty, P, "main"), "0001");
});

test("slugify", () => {
  assert.equal(slugify("Password Reset!"), "password-reset");
  assert.equal(slugify("  --x--  "), "x");
  assert.equal(slugify("!!!"), null);
  assert.equal(slugify("a".repeat(39) + " bcd"), "a".repeat(39), "cut at 40 without a trailing dash");
});

test("phase lists accept dashes and ignore mandatory phases", () => {
  assert.deepEqual(parsePhases(CONFIG, "security-audit, planning, design"), { value: ["security_audit", "design"] });
  assert.deepEqual(parsePhases(CONFIG, "-"), { value: [] });
  assert.deepEqual(parsePhases(CONFIG, "qa"), {
    error: "unknown phase 'qa' (optional: design, testing, reviewing, security_audit, deploy)",
  });
});

test("phase warnings", () => {
  assert.match(phaseWarnings(["intake"], ["be"]).join("\n"), /only the developers' unit tests/);
  assert.match(phaseWarnings(["reviewing"], ["be"]).join("\n"), /No Testing:/);
  assert.match(phaseWarnings(["testing"], ["be"]).join("\n"), /No Reviewing:/);
  assert.doesNotMatch(phaseWarnings(["testing", "reviewing", "security_audit"], ["be"]).join("\n"), /No /);
  assert.match(phaseWarnings(["testing", "reviewing", "security_audit"], ["fe"]).join("\n"), /No Design/);
  assert.match(phaseWarnings(["deploy"], ["be"]).join("\n"), /Deploy is not designed yet/);
});
