import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "./cli.js";
import { CONFIG_TEXT, ROOT, healthyMachine } from "./testing.js";

async function mas(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, {
    sys: healthyMachine(),
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    masRoot: ROOT,
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

test("no command shows help", async () => {
  const r = await mas();
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Usage: mas/);
});

test("--version prints a semver", async () => {
  const r = await mas("--version");
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^\d+\.\d+\.\d+$/);
});

test("unknown command fails with a hint", async () => {
  const r = await mas("nope");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown command 'nope'/);
});

test("doctor on a healthy machine exits 0", async () => {
  const r = await mas("doctor");
  assert.equal(r.code, 0);
  assert.match(r.stdout, /All checks passed/);
});

test("doctor with an invalid config.yaml lists the problems and exits 1", async () => {
  const sys = healthyMachine();
  sys.files[`${ROOT}/config.yaml`] = CONFIG_TEXT.replace("notify: macos", "notify: slack");
  const err: string[] = [];
  const code = await run(["doctor"], { sys, io: { out: () => {}, err: (l) => err.push(l) }, masRoot: ROOT });
  assert.equal(code, 1);
  assert.match(err.join("\n"), /config\.yaml is invalid:\n  - defaults\.notify: expected one of macos, none, got "slack"/);
});
