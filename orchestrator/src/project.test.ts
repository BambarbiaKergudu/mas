import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigError } from "./config.js";
import { applyProject, loadProject, parseProject } from "./project.js";
import { CONFIG, healthyMachine } from "./testing.js";

/** The example from CONCEPT.md section 9.4 (plus version). */
const EXAMPLE = `version: 1
base_branch: main
checks: npm run verify
tests: ["tests/**", "**/*.test.ts"]
tracks:
  be: ["server/**"]
  fe: ["client/**"]
github: { repo: user/shop }
budget_usd: 15
pause_after: [planning]
mcp_extra: {}
roles:
  architect: { model: fable-5.1 }
`;

function problems(text: string): string[] {
  try {
    parseProject(text);
  } catch (e) {
    assert.ok(e instanceof ConfigError, String(e));
    return e.problems;
  }
  return [];
}

const edit = (from: string | RegExp, to: string) => {
  const t = EXAMPLE.replace(from, to);
  assert.notEqual(t, EXAMPLE, `pattern ${from} not found`);
  return problems(t);
};

test("the CONCEPT.md example parses", () => {
  const p = parseProject(EXAMPLE);
  assert.equal(p.baseBranch, "main");
  assert.deepEqual(p.tracks, { fe: ["client/**"], be: ["server/**"] });
  assert.equal(p.github.repo, "user/shop");
  assert.equal(p.budgetUsd, 15);
  assert.deepEqual(p.pauseAfter, ["planning"]);
  assert.deepEqual(p.roles, { architect: { model: "fable-5.1" } });
});

test("optional keys can be left out", () => {
  const p = parseProject(EXAMPLE.replace(/^budget_usd[\s\S]*$/m, ""));
  assert.equal(p.budgetUsd, undefined);
  assert.equal(p.pauseAfter, undefined);
  assert.deepEqual(p.roles, {});
  assert.deepEqual(p.mcpExtra, {});
});

test("one track is enough, none is not", () => {
  assert.deepEqual(edit('  be: ["server/**"]\n', ""), []);
  assert.deepEqual(edit('  be: ["server/**"]\n  fe: ["client/**"]', "  {}"), ["tracks: needs at least one of fe, be"]);
  assert.deepEqual(edit("  be:", "  db:"), ["tracks.db: unknown key"]);
});

test("tracks can't share a folder", () => {
  assert.deepEqual(edit('["server/**"]', '["client/**"]'), ["tracks: fe and be both own client/**"]);
});

test("required keys, repo format and overrides are checked", () => {
  assert.deepEqual(edit(/^checks: .*\n/m, ""), ["missing 'checks'"]);
  assert.deepEqual(edit("repo: user/shop", "repo: shop"), ['github.repo: expected owner/name, got "shop"']);
  assert.deepEqual(edit("tests: [\"tests/**\", \"**/*.test.ts\"]", "tests: []"), ["tests: empty list"]);
  assert.match(edit("model: fable-5.1", "model: gpt-5")[0] ?? "", /^roles\.architect\.model: expected one of/);
  assert.deepEqual(edit("architect: { model: fable-5.1 }", "architect: {}"), ["roles.architect: needs model and/or effort"]);
  assert.deepEqual(edit("architect:", "pm:"), ["roles.pm: unknown key"]);
  assert.deepEqual(edit("version: 1", "version: 2"), ["version: this mas understands version 1, got 2"]);
});

test("mcp_extra accepts any server names, but each must be a mapping", () => {
  assert.deepEqual(edit("mcp_extra: {}", "mcp_extra:\n  stripe: { command: npx, env: { KEY: '${STRIPE_KEY}' } }"), []);
  assert.deepEqual(edit("mcp_extra: {}", "mcp_extra:\n  stripe: npx"), ['mcp_extra.stripe: expected a mapping, got "npx"']);
});

test("project values win over config.yaml", () => {
  const merged = applyProject(CONFIG, parseProject(EXAMPLE));
  assert.equal(merged.defaults.budgetUsd, 15);
  assert.deepEqual(merged.defaults.pauseAfter, ["planning"]);
  assert.deepEqual(merged.roles.architect, { ...CONFIG.roles.architect, model: "fable-5.1" });
  assert.deepEqual(merged.roles.qa, CONFIG.roles.qa);
  assert.equal(CONFIG.roles.architect.model, "opus-5.5", "global config is not mutated");
});

test("without overrides the global values stay", () => {
  const merged = applyProject(CONFIG, parseProject(EXAMPLE.replace(/^budget_usd[\s\S]*$/m, "")));
  assert.deepEqual(merged, CONFIG);
});

test("loadProject returns null when the project has no project.yaml", async () => {
  const m = healthyMachine();
  assert.equal(await loadProject(m, "/p"), null);
  m.files["/p/.agents/project.yaml"] = EXAMPLE;
  assert.equal((await loadProject(m, "/p"))?.checks, "npm run verify");
});
