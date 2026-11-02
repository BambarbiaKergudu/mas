import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHECKS,
  formatResults,
  ghTokenKind,
  hasKeyAssignment,
  runChecks,
  versionAtLeast,
  wrapperTarget,
  type Result,
} from "./doctor.js";
import { CLAUDE, CONFIG, HOME, KB, PREFLIGHT, ROOT, WRAPPER, healthyMachine as healthy } from "./testing.js";
import type { Sys } from "./sys.js";

async function check(sys: Sys, name: string): Promise<Result> {
  const c = CHECKS.find((c) => c.name === name);
  assert.ok(c, `no check named ${name}`);
  const [r] = await runChecks({ sys, masRoot: ROOT, config: CONFIG }, [c]);
  assert.ok(r);
  return r;
}

test("healthy machine passes every check", async () => {
  const results = await runChecks({ sys: healthy(), masRoot: ROOT, config: CONFIG });
  const bad = results.filter((r) => r.level !== "ok");
  assert.deepEqual(bad, []);
  assert.match(formatResults(results), /All checks passed$/);
});

test("missing required tool fails with an install hint", async () => {
  const sys = healthy();
  delete sys.execs["gitleaks version"];
  const r = await check(sys, "gitleaks");
  assert.equal(r.level, "fail");
  assert.equal(r.hint, "brew install gitleaks");
});

test("missing optional tool only warns", async () => {
  const sys = healthy();
  delete sys.execs["herdr --version"];
  assert.equal((await check(sys, "herdr")).level, "warn");
});

test("old node fails", async () => {
  const sys = healthy();
  sys.nodeVersion = "22.1.0";
  assert.equal((await check(sys, "node")).level, "fail");
});

test("wrapper writable by the user fails", async () => {
  const sys = healthy();
  sys.stats[WRAPPER] = { uid: 501, mode: 0o755, isDirectory: false };
  assert.match((await check(sys, "wrapper")).detail, /not owned by root/);
  sys.stats[WRAPPER] = { uid: 0, mode: 0o775, isDirectory: false };
  assert.match((await check(sys, "wrapper")).detail, /writable/);
});

test("preflight readable by others fails", async () => {
  const sys = healthy();
  sys.stats[PREFLIGHT] = { uid: 0, mode: 0o744, isDirectory: false };
  assert.equal((await check(sys, "preflight")).level, "fail");
});

test("sudo rule: missing rule, blocked preflight, and rule allowing arguments", async () => {
  const sys = healthy();
  const key = `sudo -n -k ${PREFLIGHT}`;
  sys.execs[key] = { code: 1, stdout: "", stderr: "sudo: a password is required" };
  assert.match((await check(sys, "sudo rule")).detail, /no NOPASSWD rule/);

  sys.execs[key] = { code: 1, stdout: "", stderr: "" };
  assert.match((await check(sys, "sudo rule")).detail, /blocked the launch/);

  sys.execs[key] = { code: 0, stdout: "", stderr: "" };
  sys.execs[`${key} doctor-test`] = { code: 0, stdout: "", stderr: "" };
  assert.match((await check(sys, "sudo rule")).detail, /allows arguments/);
});

test("claude check follows the wrapper's exec path", async () => {
  const sys = healthy();
  sys.files[WRAPPER] = `#!/bin/bash\nexec /opt/claude "$@"\n`;
  const r = await check(sys, "claude");
  assert.equal(r.level, "fail");
  assert.match(r.detail, /\/opt\/claude not found/);
});

test("API key in env or ~/.zshrc fails", async () => {
  const sys = healthy();
  sys.files[`${HOME}/.zshrc`] = "export ANTHROPIC_API_KEY=sk-ant-xxx\n";
  assert.equal((await check(sys, "no key in env")).level, "fail");
  sys.files[`${HOME}/.zshrc`] = "";
  sys.env.ANTHROPIC_API_KEY = "sk-ant-xxx";
  assert.equal((await check(sys, "no key in env")).level, "fail");
});

test("results never contain the key", async () => {
  const sys = healthy();
  sys.env.ANTHROPIC_API_KEY = "sk-ant-secret";
  sys.files[`${HOME}/.zshrc`] = "export ANTHROPIC_API_KEY=sk-ant-secret\n";
  const out = formatResults(await runChecks({ sys, masRoot: ROOT, config: CONFIG }));
  assert.doesNotMatch(out, /sk-ant-secret/);
});

test("classic gh token warns, logged out fails", async () => {
  const sys = healthy();
  sys.execs["gh auth status"] = { code: 0, stdout: "  - Token: ghp_****", stderr: "" };
  assert.equal((await check(sys, "gh auth")).level, "warn");
  sys.execs["gh auth status"] = { code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts" };
  assert.equal((await check(sys, "gh auth")).level, "fail");
});

test("mas link pointing elsewhere warns", async () => {
  const sys = healthy();
  sys.links[`${HOME}/.local/bin/mas`] = "/Users/me/mas/bin/mas";
  const r = await check(sys, "mas on PATH");
  assert.equal(r.level, "warn");
  assert.equal(r.hint, "mas install");
});

test("knowledge base: missing remote, unpushed commits, never pushed", async () => {
  const sys = healthy();
  assert.equal((await check(sys, "knowledge base")).level, "ok");

  sys.execs[`git -C ${KB} status --porcelain --branch`] = { code: 0, stdout: "## main...origin/main [ahead 2]\n", stderr: "" };
  const ahead = await check(sys, "knowledge base");
  assert.equal(ahead.level, "warn");
  assert.match(ahead.detail, /2 commit\(s\) not pushed/);

  sys.execs[`git -C ${KB} status --porcelain --branch`] = { code: 0, stdout: "## main\n", stderr: "" };
  assert.match((await check(sys, "knowledge base")).detail, /not pushed yet/);

  delete sys.execs[`git -C ${KB} remote get-url origin`];
  assert.match((await check(sys, "knowledge base")).detail, /no GitHub remote/);
});

test("a crashing check is reported, not thrown", async () => {
  const sys = healthy();
  sys.stat = async () => {
    throw new Error("boom");
  };
  const r = await check(sys, "wrapper");
  assert.equal(r.level, "fail");
  assert.match(r.detail, /boom/);
});

test("parsers", () => {
  assert.equal(wrapperTarget('exec "/a b/claude" "$@"'), "/a b/claude");
  assert.equal(wrapperTarget(`exec ${CLAUDE} "$@"`), CLAUDE);
  assert.equal(wrapperTarget("echo hi"), null);
  assert.equal(ghTokenKind("Token: github_pat_***"), "fine-grained");
  assert.equal(ghTokenKind("Token: gho_***"), "oauth");
  assert.equal(hasKeyAssignment("# ANTHROPIC_API_KEY=x"), false);
  assert.equal(hasKeyAssignment("  ANTHROPIC_API_KEY=x"), true);
  assert.ok(versionAtLeast([2, 39, 5], [2, 20]));
  assert.ok(!versionAtLeast([2, 9], [2, 20]));
});
