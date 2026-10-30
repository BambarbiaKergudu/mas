import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "./cli.js";

test("no command shows help", () => {
  const r = run([]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Usage: mas/);
});

test("--version prints a semver", () => {
  const r = run(["--version"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^\d+\.\d+\.\d+$/);
});

test("unknown command fails with a hint", () => {
  const r = run(["nope"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown command 'nope'/);
});
