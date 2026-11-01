import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHECKS,
  PREFLIGHT,
  WRAPPER,
  formatResults,
  ghTokenKind,
  hasKeyAssignment,
  runChecks,
  versionAtLeast,
  wrapperTarget,
  type Result,
} from "./doctor.js";
import type { ExecResult, FileInfo, Sys } from "./sys.js";

const HOME = "/Users/me";
const ROOT = "/Users/me/Development/mas";
const CLAUDE = "/Users/me/.local/bin/claude";

/** A machine where every check passes; tests override single pieces. */
function healthy(): Sys & {
  execs: Record<string, ExecResult>;
  files: Record<string, string>;
  stats: Record<string, FileInfo>;
  links: Record<string, string>;
} {
  const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });
  const execs: Record<string, ExecResult> = {
    "npm --version": ok("11.20.0"),
    "git --version": ok("git version 2.39.5 (Apple Git-154)"),
    "gitleaks version": ok("8.30.0"),
    "osv-scanner --version": ok("osv-scanner version: 2.3.0"),
    "socket --version": ok("1.1.0"),
    "herdr --version": ok("herdr 0.9.1"),
    "semgrep --version": ok("1.140.0"),
    [`${CLAUDE} --version`]: ok("3.1.4 (Claude Code)"),
    [`sudo -n -k ${PREFLIGHT}`]: ok(""),
    [`sudo -n -k ${PREFLIGHT} doctor-test`]: {
      code: 1,
      stdout: "",
      stderr: "sudo: a password is required",
    },
    "security find-generic-password -s anthropic-api-key": ok("keychain: ..."),
    "gh auth status": ok("  - Token: github_pat_*****"),
  };
  const files: Record<string, string> = {
    [WRAPPER]: `#!/bin/bash\nsudo -n ${PREFLIGHT} || exit 1\nexec ${CLAUDE} "$@"\n`,
    [`${HOME}/.claude/settings.json`]: JSON.stringify({
      apiKeyHelper: "/usr/bin/security find-generic-password -s anthropic-api-key -w",
    }),
    [`${HOME}/.zshrc`]: 'alias claude="/usr/local/bin/safe-claude"\n',
  };
  const dir = { uid: 501, mode: 0o755, isDirectory: true };
  const stats: Record<string, FileInfo> = {
    [WRAPPER]: { uid: 0, mode: 0o755, isDirectory: false },
    [PREFLIGHT]: { uid: 0, mode: 0o700, isDirectory: false },
    "/usr/bin/osascript": { uid: 0, mode: 0o755, isDirectory: false },
    [`${HOME}/Library/Caches/ms-playwright`]: dir,
    [`${HOME}/Development/mas-knowledge/.git`]: dir,
  };
  const links: Record<string, string> = {
    [`${HOME}/.local/bin/mas`]: `${ROOT}/bin/mas`,
    [`${ROOT}/bin/mas`]: `${ROOT}/bin/mas`,
  };
  return {
    execs,
    files,
    stats,
    links,
    async exec(cmd, args) {
      return execs[[cmd, ...args].join(" ")] ?? { code: 127, stdout: "", stderr: "" };
    },
    async stat(p) {
      return stats[p] ?? null;
    },
    async readFile(p) {
      return files[p] ?? null;
    },
    async realpath(p) {
      return links[p] ?? null;
    },
    env: { PATH: `/opt/homebrew/bin:${HOME}/.local/bin:/usr/bin` },
    home: HOME,
    nodeVersion: "26.13.0",
  };
}

async function check(sys: Sys, name: string): Promise<Result> {
  const c = CHECKS.find((c) => c.name === name);
  assert.ok(c, `no check named ${name}`);
  const [r] = await runChecks({ sys, masRoot: ROOT }, [c]);
  assert.ok(r);
  return r;
}

test("healthy machine passes every check", async () => {
  const results = await runChecks({ sys: healthy(), masRoot: ROOT });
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
  const out = formatResults(await runChecks({ sys, masRoot: ROOT }));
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
