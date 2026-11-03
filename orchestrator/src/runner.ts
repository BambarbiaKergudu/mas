import { join, relative } from "node:path";
import { MODEL_IDS, type Config, type Effort, type Model } from "./config.js";
import type { Io } from "./install.js";
import type { Sys } from "./sys.js";

// One headless Claude Code run through the launch wrapper (CONCEPT.md sections 7.1, 12.5, 13).
// Without herdr the run is a plain subprocess; its progress is printed as it happens.

/** Built-in tools for roles that only read the project and write documents. */
export const DOCUMENT_TOOLS = ["Read", "Grep", "Glob", "Write", "Edit"];

export interface RunRequest {
  model: Model;
  effort: Effort;
  system: string;
  prompt: string;
  /** Working directory of the agent (the project root). */
  cwd: string;
  sessionId: string;
  /** Continue `sessionId` with `prompt` instead of starting it. */
  resume: boolean;
  maxBudgetUsd: number;
  tools: string[];
  mcpServers: Record<string, unknown>;
  /** Folder for events.jsonl and stderr.log. */
  logDir: string;
  /** Label in front of progress lines, e.g. "architect". */
  label: string;
}

export type OutcomeKind =
  /** Claude finished normally. */
  | "done"
  /** The wrapper refused before Claude produced anything (preflight, kill switch). */
  | "blocked"
  /** Claude started, then failed. */
  | "crash"
  | "refusal"
  /** --max-budget-usd was reached. */
  | "budget";

export interface Outcome {
  kind: OutcomeKind;
  sessionId: string;
  costUsd: number;
  /** Claude's final reply, or the error. */
  text: string;
  /** Last stderr lines (the wrapper logs there). */
  stderr: string[];
}

export function claudeArgs(config: Config, r: RunRequest): string[] {
  return [
    "-p", r.prompt,
    "--output-format", "stream-json",
    "--verbose",
    "--model", MODEL_IDS[r.model],
    "--effort", r.effort,
    "--append-system-prompt", r.system,
    "--tools", r.tools.join(","),
    "--permission-mode", "acceptEdits",
    "--permission-prompts", "none",
    "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers: r.mcpServers }),
    "--settings", JSON.stringify({ apiKeyHelper: config.claude.apiKeyHelper }),
    "--max-budget-usd", Math.max(0.01, r.maxBudgetUsd).toFixed(2),
    ...(r.resume ? ["--resume", r.sessionId] : ["--session-id", r.sessionId]),
  ];
}

type Event = Record<string, any>; // stream-json events are loosely typed

/** One readable progress line for a stream-json event, or null. */
export function describeEvent(e: Event, cwd: string): string | null {
  if (e.type === "system" && e.subtype === "init") {
    const mcp = (e.mcp_servers ?? []) as { name: string; status: string }[];
    const bad = mcp.filter((s) => s.status !== "connected").map((s) => `${s.name} (${s.status})`);
    return `started ${e.model}${bad.length ? ` · MCP not connected: ${bad.join(", ")}` : ""}`;
  }
  if (e.type === "assistant") {
    const lines: string[] = [];
    for (const c of e.message?.content ?? []) {
      if (c.type === "tool_use") lines.push(`${c.name} ${toolTarget(c.input ?? {}, cwd)}`.trimEnd());
      if (c.type === "text" && c.text?.trim()) lines.push(`“${oneLine(c.text, 100)}”`);
    }
    return lines.length ? lines.join("\n") : null;
  }
  if (e.type === "user") {
    const errors = (Array.isArray(e.message?.content) ? e.message.content : []).filter(
      (c: Event) => c.type === "tool_result" && c.is_error,
    );
    return errors.length ? `✗ ${oneLine(String(errors[0].content ?? "tool error"), 100)}` : null;
  }
  return null;
}

function toolTarget(input: Event, cwd: string): string {
  const path = input.file_path ?? input.path ?? input.notebook_path;
  if (typeof path === "string") {
    const rel = relative(cwd, path);
    return rel.startsWith("..") ? path : rel || ".";
  }
  if (typeof input.pattern === "string") return JSON.stringify(input.pattern);
  if (typeof input.command === "string") return oneLine(input.command, 80);
  if (typeof input.query === "string") return JSON.stringify(input.query);
  return "";
}

function oneLine(text: string, max: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Classifies the final result event (CONCEPT.md section 7.5). */
export function classify(started: boolean, result: Event | undefined): OutcomeKind {
  if (!started) return "blocked";
  if (!result) return "crash";
  if (result.stop_reason === "refusal") return "refusal";
  if (String(result.subtype ?? "").includes("budget")) return "budget";
  return result.subtype === "success" && !result.is_error ? "done" : "crash";
}

export async function runClaude(sys: Sys, config: Config, r: RunRequest, io: Io): Promise<Outcome> {
  await sys.mkdir(r.logDir);
  const events = join(r.logDir, "events.jsonl");
  const stderrLog = join(r.logDir, "stderr.log");
  const stderr: string[] = [];
  let started = false;
  let result: Event | undefined;
  let sessionId = r.sessionId;
  const writes: Promise<void>[] = [];
  const say = (line: string) => io.out(`  ${r.label} │ ${line}`);

  const code = await sys.spawn(config.claude.command, claudeArgs(config, r), {
    cwd: r.cwd,
    onStdout(line) {
      writes.push(sys.appendFile(events, `${line}\n`));
      let e: Event;
      try {
        e = JSON.parse(line) as Event;
      } catch {
        return; // not an event (e.g. a stray print); kept in the log only
      }
      if (e.type === "system" && e.subtype === "init") {
        started = true;
        sessionId = e.session_id ?? sessionId;
      }
      if (e.type === "result") result = e;
      const text = describeEvent(e, r.cwd);
      if (text) for (const l of text.split("\n")) say(l);
    },
    onStderr(line) {
      writes.push(sys.appendFile(stderrLog, `${line}\n`));
      stderr.push(line);
      if (stderr.length > 20) stderr.shift();
    },
  });
  await Promise.all(writes);

  if (code === 127) {
    return { kind: "blocked", sessionId, costUsd: 0, text: `${config.claude.command} not found`, stderr };
  }
  const kind = classify(started, result);
  const costUsd = typeof result?.total_cost_usd === "number" ? result.total_cost_usd : 0;
  const text = String(result?.result ?? result?.subtype ?? (started ? `exited with code ${code}` : "no output"));
  return { kind, sessionId, costUsd, text, stderr };
}
