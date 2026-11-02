import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "./cli.js";

test("no command shows help", async () => {
  const r = await run([]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Usage: mas/);
});

test("--version prints a semver", async () => {
  const r = await run(["--version"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^\d+\.\d+\.\d+$/);
});

test("unknown command fails with a hint", async () => {
  const r = await run(["nope"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown command 'nope'/);
});
