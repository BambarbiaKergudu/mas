import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigError, PHASES, ROLES, expandHome, keychainService, loadConfig, parseConfig } from "./config.js";
import { CONFIG, CONFIG_TEXT, HOME, ROOT, healthyMachine } from "./testing.js";

/** Problems reported for config.yaml after replacing `from` with `to` (must match once). */
function problemsAfter(from: string | RegExp, to: string): string[] {
  const text = CONFIG_TEXT.replace(from, to);
  assert.notEqual(text, CONFIG_TEXT, `pattern ${from} not found in config.yaml`);
  try {
    parseConfig(text, HOME);
  } catch (e) {
    assert.ok(e instanceof ConfigError, String(e));
    return e.problems;
  }
  return [];
}

test("the committed config.yaml is valid and complete", () => {
  assert.equal(CONFIG.claude.command, "/usr/local/bin/safe-claude");
  assert.equal(CONFIG.claude.keychainService, "anthropic-api-key");
  assert.equal(CONFIG.knowledgeBase.path, `${HOME}/Development/mas-knowledge`);
  assert.deepEqual(Object.keys(CONFIG.roles), [...ROLES]);
  assert.deepEqual(Object.keys(CONFIG.phases), [...PHASES]);
  assert.deepEqual(CONFIG.roles.architect, {
    model: "opus-5.5", effort: "high", mcp: ["kb-search", "docs"], cli: [], kb: "none",
  });
  assert.equal(CONFIG.roles.librarian.kb, "read-write");
  assert.deepEqual(CONFIG.phases.implementation.owner, ["fe-dev", "be-dev"]);
  assert.equal(CONFIG.phases.clarify.approval, "always");
  assert.equal(CONFIG.phases.design.mandatory, false);
  assert.deepEqual(CONFIG.complexity.critical, { model: "opus-5.5", effort: "high" });
  assert.equal(CONFIG.limits.budgetWarnAt, 0.8);
  assert.equal(CONFIG.limits.refusal_retries, 1);
});

test("loadConfig reads config.yaml from the mas root", async () => {
  assert.deepEqual(await loadConfig(healthyMachine(), ROOT), CONFIG);
});

test("missing config.yaml is reported with its path", async () => {
  const m = healthyMachine();
  delete m.files[`${ROOT}/config.yaml`];
  await assert.rejects(loadConfig(m, ROOT), (e: ConfigError) => {
    assert.equal(e.file, `${ROOT}/config.yaml`);
    assert.deepEqual(e.problems, ["file not found"]);
    return true;
  });
});

test("YAML syntax errors name the line", () => {
  const [p] = problemsAfter("defaults:\n", "defaults:\n  budget_usd: [\n");
  assert.match(p ?? "", /^line \d+: /);
});

test("unknown keys are errors, so typos never fall back to defaults", () => {
  assert.deepEqual(problemsAfter("  budget_usd: 10", "  budget_usd: 10\n  budjet: 5"), [
    "defaults.budjet: unknown key",
  ]);
  assert.deepEqual(problemsAfter("effort: high,   mcp: [docs] }", "effort: high, mpc: [docs] }"), [
    "roles.reviewer.mpc: unknown key",
  ]);
});

test("unknown model, effort, role and phase names are rejected", () => {
  assert.deepEqual(problemsAfter("architect: { model: opus-5.5", "architect: { model: opus-6"), [
    'roles.architect.model: expected one of opus-5.5, sonnet-5.5, fable-5.1, got "opus-6"',
  ]);
  assert.match(problemsAfter("effort: low }", "effort: lowest }")[0] ?? "", /^complexity\.trivial\.effort: /);
  assert.match(problemsAfter("contributors: [ux, security]", "contributors: [ux, secrity]")[0] ?? "",
    /^phases\.reviewing\.contributors\[1\]: expected one of architect/);
  assert.match(problemsAfter("pause_after: []", "pause_after: [planing]")[0] ?? "",
    /^defaults\.pause_after\[0\]: expected one of intake/);
});

test("every role and phase must be configured", () => {
  assert.deepEqual(problemsAfter(/^  deploy: .*\n/m, ""), ["phases: missing 'deploy'"]);
  assert.deepEqual(problemsAfter(/^  qa: +\[staging, "\{tests\}"\]\n/m, ""), ["write_paths: missing 'qa'"]);
  assert.deepEqual(problemsAfter("  ux:        [staging]", "  ux:        [staging]\n  pm:        [staging]"), [
    "write_paths.pm: unknown key",
  ]);
});

test("write paths must include staging", () => {
  assert.deepEqual(problemsAfter("reviewer:  [staging]", "reviewer:  [src/**]"), [
    "write_paths.reviewer: must include 'staging'",
  ]);
});

test("parallel needs two or more owners", () => {
  assert.deepEqual(problemsAfter("owner: [fe-dev, be-dev]", "owner: [fe-dev]"), [
    "phases.implementation.parallel: needs a list of two or more owners",
  ]);
});

test("numbers and limits are range-checked", () => {
  assert.deepEqual(problemsAfter("budget_usd: 10", "budget_usd: -1"), [
    "defaults.budget_usd: expected a positive number, got -1",
  ]);
  assert.deepEqual(problemsAfter("major_retries: 3", "major_retries: 2.5"), [
    "limits.major_retries: expected a whole number ≥ 0, got 2.5",
  ]);
  assert.deepEqual(problemsAfter("budget_warn_at: 0.8", "budget_warn_at: 80"), [
    "limits.budget_warn_at: expected a fraction between 0 and 1, got 80",
  ]);
});

test("claude paths must be absolute and the helper must name a Keychain item", () => {
  assert.match(problemsAfter("command: /usr/local/bin/safe-claude", "command: safe-claude")[0] ?? "",
    /^claude\.command: expected an absolute path/);
  assert.deepEqual(problemsAfter('"security find-generic-password -s anthropic-api-key -w"', '"cat ~/key"'), [
    "claude.api_key_helper: must name the Keychain item with -s <service>",
  ]);
});

test("a newer config version is refused", () => {
  assert.deepEqual(problemsAfter(/^version: 1/m, "version: 2"), [
    "version: this mas understands version 1, got 2",
  ]);
});

test("all problems are reported at once", () => {
  const text = CONFIG_TEXT.replace("budget_usd: 10", "budget_usd: 0").replace("notify: macos", "notify: slack");
  assert.throws(() => parseConfig(text, HOME), (e: ConfigError) => e.problems.length === 2);
});

test("keychainService reads -s in any quoting", () => {
  assert.equal(keychainService("security find-generic-password -s anthropic-api-key -w"), "anthropic-api-key");
  assert.equal(keychainService(`/usr/bin/security find-generic-password -s "my key" -w`), "my key");
  assert.equal(keychainService("security find-generic-password -w"), null);
});

test("expandHome expands only a leading ~", () => {
  assert.equal(expandHome("~/x", HOME), `${HOME}/x`);
  assert.equal(expandHome("~", HOME), HOME);
  assert.equal(expandHome("/a/~/b", HOME), "/a/~/b");
});
