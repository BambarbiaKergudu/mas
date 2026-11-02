import { test } from "node:test";
import assert from "node:assert/strict";
import { KB_FOLDERS, KB_INDEX, install } from "./install.js";
import { KB_REMOTE } from "./doctor.js";
import { HOME, KB, ROOT, healthyMachine, type FakeMachine } from "./testing.js";
const LINK = `${HOME}/.local/bin/mas`;

/** Healthy machine before mas install: no link, no knowledge base. */
function freshMachine(): FakeMachine {
  const m = healthyMachine();
  delete m.links[LINK];
  delete m.stats[KB];
  delete m.stats[`${KB}/.git`];
  return m;
}

async function runInstall(m: FakeMachine) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await install({ sys: m, masRoot: ROOT }, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

const LS_REMOTE = `git ls-remote --heads ${KB_REMOTE}`;
const kbCalls = (m: FakeMachine) => m.calls.filter((c) => c.startsWith(`${KB}$`));

function assertKbCreated(m: FakeMachine) {
  for (const f of KB_FOLDERS) assert.equal(m.files[`${KB}/${f}/.gitkeep`], "");
  assert.ok(m.stats[`${KB}/attachments`]);
  assert.match(m.files[`${KB}/.gitignore`] ?? "", /^attachments\/$/m);
  assert.equal(m.files[`${KB}/INDEX.md`], KB_INDEX);
}

test("fresh machine: builds, links and clones the knowledge base from GitHub", async () => {
  const m = freshMachine();
  const r = await runInstall(m);
  assert.equal(r.code, 0, r.stderr);

  assert.ok(m.calls.includes(`${ROOT}/orchestrator$ npm ci`));
  assert.ok(m.calls.includes(`${ROOT}/orchestrator$ npm run build`));
  assert.equal(m.links[LINK], `${ROOT}/bin/mas`);

  assert.ok(m.calls.includes(`$ git clone -q ${KB_REMOTE} ${KB}`));
  assert.equal(m.files[`${KB}/INDEX.md`], undefined, "a clone brings its own files");
  assert.deepEqual(kbCalls(m), []);
  assert.match(r.stdout, /cloned/);
});

test("empty GitHub repo: creates the knowledge base and pushes it", async () => {
  const m = freshMachine();
  m.execs[LS_REMOTE] = { code: 0, stdout: "", stderr: "" };
  const r = await runInstall(m);
  assert.equal(r.code, 0, r.stderr);
  assertKbCreated(m);
  assert.deepEqual(kbCalls(m), [
    `${KB}$ git init -b main`,
    `${KB}$ git add -A`,
    `${KB}$ git commit -q -m Initialize knowledge base`,
    `${KB}$ git remote add origin ${KB_REMOTE}`,
    `${KB}$ git push -q -u origin main`,
  ]);
  assert.ok(!m.calls.some((c) => c.includes("git clone")));
});

test("missing GitHub repo: creates locally with the remote set, explains how to push", async () => {
  const m = freshMachine();
  m.execs[LS_REMOTE] = { code: 128, stdout: "", stderr: "remote: Repository not found.\nfatal: repository not found" };
  const r = await runInstall(m);
  assert.equal(r.code, 0, r.stderr);
  assertKbCreated(m);
  assert.ok(kbCalls(m).includes(`${KB}$ git remote add origin ${KB_REMOTE}`));
  assert.ok(!kbCalls(m).some((c) => c.includes("push")));
  assert.match(r.stdout, /not found \(or your token has no access\)[\s\S]*push -u origin main/);
});

test("GitHub unreachable: stops without creating anything", async () => {
  const m = freshMachine();
  m.execs[LS_REMOTE] = { code: 128, stdout: "", stderr: "fatal: unable to access: Could not resolve host: github.com" };
  const r = await runInstall(m);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Could not resolve host[\s\S]*Nothing was created/);
  assert.equal(m.stats[KB], undefined);
  assert.deepEqual(kbCalls(m), []);
});

test("failed push after creating: install succeeds, warns the commit is local", async () => {
  const m = freshMachine();
  m.execs[LS_REMOTE] = { code: 0, stdout: "", stderr: "" };
  m.execs["git push -q -u origin main"] = { code: 1, stdout: "", stderr: "error: failed to push" };
  const r = await runInstall(m);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /push failed, the commit is only local/);
});

test("knowledge-base git commands never wait for a password prompt", async () => {
  const m = freshMachine();
  m.execs[LS_REMOTE] = { code: 0, stdout: "", stderr: "" };
  const envs: (Record<string, string> | undefined)[] = [];
  const exec = m.exec.bind(m);
  m.exec = (cmd, args, opts) => {
    // Skip the doctor's local `git --version` check.
    if (cmd === "git" && args[0] !== "--version") envs.push(opts?.env);
    return exec(cmd, args, opts);
  };
  await runInstall(m);
  assert.equal(envs.length, 6, "ls-remote + init, add, commit, remote, push");
  for (const env of envs) assert.equal(env?.GIT_TERMINAL_PROMPT, "0");
});

test("failed required check stops before changing anything", async () => {
  const m = freshMachine();
  delete m.execs["gitleaks version"];
  const r = await runInstall(m);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Nothing was changed/);
  assert.ok(!m.calls.some((c) => c.includes("npm ci")));
  assert.equal(m.links[LINK], undefined);
  assert.equal(m.files[`${KB}/INDEX.md`], undefined);
});

test("missing link and knowledge base don't block install", async () => {
  const r = await runInstall(freshMachine());
  assert.doesNotMatch(r.stdout, /warning/);
});

test("build failure stops and shows npm's output", async () => {
  const m = freshMachine();
  m.execs["npm ci"] = { code: 1, stdout: "", stderr: "npm error ERESOLVE could not resolve" };
  const r = await runInstall(m);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /npm ci failed:[\s\S]*ERESOLVE/);
  assert.equal(m.links[LINK], undefined);
});

test("re-running on an installed machine changes nothing", async () => {
  const m = healthyMachine();
  const before = JSON.stringify({ files: m.files, links: m.links });
  const r = await runInstall(m);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /already linked/);
  assert.match(r.stdout, /already exists, left unchanged/);
  assert.equal(JSON.stringify({ files: m.files, links: m.links }), before);
  assert.ok(!m.calls.some((c) => c.startsWith(KB)));
});

test("a foreign file at ~/.local/bin/mas is never overwritten", async () => {
  const m = freshMachine();
  m.links[LINK] = "/opt/other/mas";
  const r = await runInstall(m);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /already exists and points to \/opt\/other\/mas/);
  assert.equal(m.links[LINK], "/opt/other/mas");
  assert.equal(m.files[`${KB}/INDEX.md`], undefined);
});

test("~/.local/bin missing from PATH gives a hint", async () => {
  const m = freshMachine();
  m.env.PATH = "/usr/bin";
  const r = await runInstall(m);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /not in PATH/);
});
