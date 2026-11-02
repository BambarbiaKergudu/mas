import { test } from "node:test";
import assert from "node:assert/strict";
import { GITIGNORE_LINES, ciMismatch, githubRepoFromUrl, init } from "./init.js";
import type { Ask } from "./prompt.js";
import { parseProject } from "./project.js";
import { CONFIG, KB, ROOT, healthyMachine, type FakeMachine } from "./testing.js";

const P = "/Users/me/Code/shop";
const FILE = `${P}/.agents/project.yaml`;
const DIR = { uid: 501, mode: 0o755, isDirectory: true };
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

/** A typical project: npm with a verify script, client/ + server/ + tests/, CI that runs verify. */
function project(): FakeMachine {
  const m = healthyMachine();
  m.cwd = `${P}/server`;
  m.execs[`git -C ${P}/server rev-parse --show-toplevel`] = ok(`${P}\n`);
  m.execs[`git -C ${P} symbolic-ref --short refs/remotes/origin/HEAD`] = ok("origin/develop\n");
  m.execs[`git -C ${P} branch --show-current`] = ok("feat/x\n");
  m.execs[`git -C ${P} remote get-url origin`] = ok("git@github.com:me/shop.git\n");
  m.links[P] = P;
  m.files[`${P}/package.json`] = JSON.stringify({ scripts: { verify: "tsc && vitest run" } });
  m.files[`${P}/package-lock.json`] = "{}";
  m.files[`${P}/.github/workflows/ci.yml`] = "jobs:\n  ci:\n    steps:\n      - run: npm run verify\n";
  m.files[`${P}/.gitignore`] = "node_modules/";
  for (const d of ["client", "server", "tests"]) m.stats[`${P}/${d}`] = DIR;
  return m;
}

/** Scripted answers; a missing answer means the user pressed Ctrl-D. */
function answers(...list: string[]): Ask & { asked: string[] } {
  const asked: string[] = [];
  return Object.assign(async (q: string) => {
    asked.push(q);
    return list.length ? (list.shift() as string) : null;
  }, { asked });
}

async function runInit(m: FakeMachine, ask: Ask | undefined, useDefaults = false) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await init({ sys: m, masRoot: ROOT, config: CONFIG }, { out: (l) => out.push(l), err: (l) => err.push(l) }, ask, { useDefaults });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

test("--default writes project.yaml from detected values", async () => {
  const m = project();
  const r = await runInit(m, undefined, true);
  assert.equal(r.code, 0, r.stderr);
  const p = parseProject(m.files[FILE] ?? "");
  assert.equal(p.baseBranch, "develop");
  assert.equal(p.checks, "npm run verify");
  assert.deepEqual(p.tests, ["tests/**", "**/*.test.*"]);
  assert.deepEqual(p.tracks, { fe: ["client/**"], be: ["server/**"] });
  assert.equal(p.github.repo, "me/shop");
  assert.equal(p.budgetUsd, CONFIG.defaults.budgetUsd);
  assert.doesNotMatch(r.stdout, /!/, "no warnings when CI runs the checks command");
});

test("gitignore gets the run folders once, after existing content", async () => {
  const m = project();
  await runInit(m, undefined, true);
  assert.equal(m.files[`${P}/.gitignore`], `node_modules/\n\n# mas: agent run logs and unvalidated outputs\n${GITIGNORE_LINES.join("\n")}\n`);
  delete m.files[FILE];
  const r = await runInit(m, undefined, true);
  assert.match(r.stdout, /already ignores/);
});

test("interactive answers override the defaults; empty answers keep them", async () => {
  const m = project();
  const ask = answers("main", "", "", "-", "", "acme/shop", "$25");
  const r = await runInit(m, ask);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(ask.asked[0], "Base branch [develop]: ");
  const p = parseProject(m.files[FILE] ?? "");
  assert.equal(p.baseBranch, "main");
  assert.equal(p.checks, "npm run verify");
  assert.deepEqual(p.tracks, { be: ["server/**"] });
  assert.equal(p.github.repo, "acme/shop");
  assert.equal(p.budgetUsd, 25);
});

test("invalid answers are asked again", async () => {
  const m = project();
  const ask = answers("", "", "", "", "", "not-a-repo", "acme/shop", "lots", "8");
  const r = await runInit(m, ask);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /enter owner\/name/);
  assert.match(r.stdout, /enter a positive number/);
  assert.equal(parseProject(m.files[FILE] ?? "").budgetUsd, 8);
});

test("both tracks empty asks for tracks again", async () => {
  const m = project();
  const ask = answers("", "", "", "-", "-", "web/**", "-", "", "");
  const r = await runInit(m, ask);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /at least one track needs folders/);
  assert.deepEqual(parseProject(m.files[FILE] ?? "").tracks, { fe: ["web/**"] });
});

test("Ctrl-D cancels without writing anything", async () => {
  const m = project();
  const r = await runInit(m, answers("main"));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /cancelled, nothing written/);
  assert.equal(m.files[FILE], undefined);
  assert.equal(m.files[`${P}/.gitignore`], "node_modules/");
});

test("--default stops when a value can't be detected", async () => {
  const m = project();
  delete m.files[`${P}/package.json`];
  const r = await runInit(m, undefined, true);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Checks command .*nothing detected/);
  assert.equal(m.files[FILE], undefined);
});

test("refuses outside a git repo, inside mas or the knowledge base, or when already set up", async () => {
  let m = project();
  m.execs[`git -C ${P}/server rev-parse --show-toplevel`] = { code: 128, stdout: "", stderr: "fatal" };
  assert.match((await runInit(m, undefined, true)).stderr, /not inside a git repository/);

  for (const inside of [ROOT, KB]) {
    m = project();
    m.cwd = inside;
    m.execs[`git -C ${inside} rev-parse --show-toplevel`] = ok(inside);
    assert.match((await runInit(m, undefined, true)).stderr, /Projects live outside mas/);
  }

  m = project();
  m.files[FILE] = "keep me";
  const r = await runInit(m, undefined, true);
  assert.match(r.stderr, /already exists/);
  assert.equal(m.files[FILE], "keep me");
});

test("without a terminal and without --default, init explains --default", async () => {
  const r = await runInit(project(), undefined);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Use --default/);
});

test("lockfile picks the package manager for verify", async () => {
  const m = project();
  m.files[`${P}/pnpm-lock.yaml`] = "";
  await runInit(m, undefined, true);
  assert.equal(parseProject(m.files[FILE] ?? "").checks, "pnpm run verify");
});

test("CI warning when workflows are missing or run something else", async () => {
  const m = project();
  assert.equal(await ciMismatch(m, P, "npm run verify"), null);
  assert.match((await ciMismatch(m, P, "npm test")) ?? "", /GitHub CI \(ci\.yml\) doesn't run `npm test`/);
  delete m.files[`${P}/.github/workflows/ci.yml`];
  assert.match((await ciMismatch(m, P, "npm run verify")) ?? "", /no GitHub CI workflow/);
});

test("github repo from https and ssh remotes", () => {
  assert.equal(githubRepoFromUrl("https://github.com/me/shop.git\n"), "me/shop");
  assert.equal(githubRepoFromUrl("https://github.com/me/shop"), "me/shop");
  assert.equal(githubRepoFromUrl("git@github.com:me/my.shop.git"), "me/my.shop");
  assert.equal(githubRepoFromUrl("https://gitlab.com/me/shop.git"), undefined);
});
