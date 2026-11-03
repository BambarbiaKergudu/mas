import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeArgs, classify, describeEvent, runClaude, type RunRequest } from "./runner.js";
import { CONFIG, WRAPPER, event, healthyMachine } from "./testing.js";

const REQ: RunRequest = {
  model: "opus-5.5", effort: "high", system: "SYS", prompt: "PROMPT", cwd: "/p", sessionId: "s-1", resume: false,
  maxBudgetUsd: 7.5, tools: ["Read", "Write"], mcpServers: {}, logDir: "/p/runs/intake-r1", label: "architect",
};

const INIT = event({ type: "system", subtype: "init", session_id: "s-1", model: "claude-opus-5-5", mcp_servers: [] });
const result = (extra: Record<string, unknown> = {}) =>
  event({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.42, result: "Done.", ...extra });

function io() {
  const out: string[] = [];
  return { out, io: { out: (l: string) => out.push(l), err: (l: string) => out.push(l) } };
}

test("claude args: model id, effort, tools, strict MCP, apiKeyHelper, budget, session", () => {
  const a = claudeArgs(CONFIG, REQ);
  const flag = (f: string) => a[a.indexOf(f) + 1];
  assert.equal(flag("-p"), "PROMPT");
  assert.equal(flag("--model"), "claude-opus-5-5");
  assert.equal(flag("--effort"), "high");
  assert.equal(flag("--append-system-prompt"), "SYS");
  assert.equal(flag("--tools"), "Read,Write");
  assert.equal(flag("--permission-prompts"), "none");
  assert.ok(a.includes("--strict-mcp-config"));
  assert.equal(flag("--mcp-config"), '{"mcpServers":{}}');
  assert.equal(JSON.parse(flag("--settings") ?? "").apiKeyHelper, CONFIG.claude.apiKeyHelper);
  assert.equal(flag("--max-budget-usd"), "7.50");
  assert.equal(flag("--session-id"), "s-1");
  const resumed = claudeArgs(CONFIG, { ...REQ, resume: true });
  assert.equal(resumed[resumed.indexOf("--resume") + 1], "s-1");
  assert.ok(!resumed.includes("--session-id"));
});

test("progress lines: tools with project-relative paths, text, tool errors, MCP problems", () => {
  const tool = (name: string, input: object) => ({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });
  assert.equal(describeEvent(tool("Read", { file_path: "/p/server/auth.ts" }), "/p"), "Read server/auth.ts");
  assert.equal(describeEvent(tool("Grep", { pattern: "reset" }), "/p"), 'Grep "reset"');
  assert.equal(describeEvent(tool("Read", { file_path: "/etc/hosts" }), "/p"), "Read /etc/hosts");
  assert.equal(describeEvent({ type: "assistant", message: { content: [{ type: "text", text: "Looking\nat auth." }] } }, "/p"), "“Looking at auth.”");
  assert.equal(describeEvent({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "denied" }] } }, "/p"), "✗ denied");
  assert.equal(
    describeEvent({ type: "system", subtype: "init", model: "m", mcp_servers: [{ name: "kb-search", status: "failed" }] }, "/p"),
    "started m · MCP not connected: kb-search (failed)",
  );
  assert.equal(describeEvent({ type: "system", subtype: "hook_started" }, "/p"), null);
});

test("classify: blocked, crash, refusal, budget, done", () => {
  assert.equal(classify(false, undefined), "blocked");
  assert.equal(classify(true, undefined), "crash");
  assert.equal(classify(true, { subtype: "success", stop_reason: "refusal" }), "refusal");
  assert.equal(classify(true, { subtype: "error_max_budget_usd", is_error: true }), "budget");
  assert.equal(classify(true, { subtype: "error_during_execution", is_error: true }), "crash");
  assert.equal(classify(true, { subtype: "success", is_error: false }), "done");
});

test("runClaude runs the wrapper, logs events and stderr, returns cost and session", async () => {
  const m = healthyMachine();
  m.onSpawn = async (_cmd, _args, o) => {
    o.onStderr("preflight ok");
    o.onStdout(INIT);
    o.onStdout("not json");
    o.onStdout(result());
    return 0;
  };
  const { out, io: sink } = io();
  const r = await runClaude(m, CONFIG, REQ, sink);
  assert.equal(m.spawned[0]?.cmd, WRAPPER);
  assert.equal(m.spawned[0]?.cwd, "/p");
  assert.deepEqual(r, { kind: "done", sessionId: "s-1", costUsd: 0.42, text: "Done.", stderr: ["preflight ok"] });
  assert.equal(m.files["/p/runs/intake-r1/events.jsonl"], `${INIT}\nnot json\n${result()}\n`);
  assert.equal(m.files["/p/runs/intake-r1/stderr.log"], "preflight ok\n");
  assert.deepEqual(out, ["  architect │ started claude-opus-5-5"]);
});

test("a wrapper that exits before Claude starts is a blocked launch", async () => {
  const m = healthyMachine();
  m.onSpawn = async (_c, _a, o) => (o.onStderr("❌ kill switch on"), 1);
  const r = await runClaude(m, CONFIG, REQ, io().io);
  assert.equal(r.kind, "blocked");
  assert.deepEqual(r.stderr, ["❌ kill switch on"]);
  m.onSpawn = async () => 127;
  assert.equal((await runClaude(m, CONFIG, REQ, io().io)).kind, "blocked");
});
