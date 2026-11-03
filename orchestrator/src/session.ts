import { join } from "node:path";
import { MODELS, MODEL_IDS, type Config, type Effort, type Model, type Price } from "./config.js";
import type { Sys } from "./sys.js";

// The interactive Clarify session (CONCEPT.md sections 4, 13): a real Claude Code session in your
// terminal, started through the launch wrapper. Interactive sessions report no cost, so it is
// estimated afterwards from the session transcript's token usage and the prices in config.yaml.

/** Built-in tools of the Clarify session: read the project, write documents, use skills and sub-agents. */
export const SESSION_TOOLS = ["Read", "Grep", "Glob", "Write", "Edit", "Skill", "Agent"];

export interface SessionRequest {
  model: Model;
  effort: Effort;
  /** Everything the agent needs to know (rules, role, phase, task, templates). */
  system: string;
  /** The first user message, shown in the session. */
  message: string;
  sessionId: string;
  resume: boolean;
  /** Folder loaded with --plugin-dir (the mas skills). */
  pluginDir: string;
  name: string;
}

export function sessionArgs(config: Config, r: SessionRequest): string[] {
  return [
    "--model", MODEL_IDS[r.model],
    "--effort", r.effort,
    "--append-system-prompt", r.system,
    "--tools", SESSION_TOOLS.join(","),
    "--permission-mode", "acceptEdits",
    "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers: {} }),
    "--settings", JSON.stringify({ apiKeyHelper: config.claude.apiKeyHelper }),
    "--plugin-dir", r.pluginDir,
    "--name", r.name,
    ...(r.resume ? ["--resume", r.sessionId] : ["--session-id", r.sessionId]),
    r.message,
  ];
}

export interface Estimate {
  usd: number;
  /** False when no transcript was found (e.g. the wrapper refused before Claude started). */
  found: boolean;
  /** Models in the transcript without a price; priced as the session's model. */
  unpriced: string[];
}

/** Cache writes cost 1.25× input (5-minute) or 2× (1-hour); cache reads 0.1× input. */
export function messageCost(usage: Record<string, any>, price: Price): number {
  const cc = usage.cache_creation as Record<string, number> | undefined;
  const write5m = cc ? (cc.ephemeral_5m_input_tokens ?? 0) : (usage.cache_creation_input_tokens ?? 0);
  const write1h = cc ? (cc.ephemeral_1h_input_tokens ?? 0) : 0;
  const tokensIn =
    (usage.input_tokens ?? 0) + write5m * 1.25 + write1h * 2 + (usage.cache_read_input_tokens ?? 0) * 0.1;
  return (tokensIn * price.input + (usage.output_tokens ?? 0) * price.output) / 1_000_000;
}

/** Transcript files of a session: <projects>/<dir>/<id>.jsonl plus sub-agent files under <dir>/<id>/. */
async function transcripts(sys: Sys, sessionId: string): Promise<string[]> {
  const projects = join(sys.home, ".claude/projects");
  const found: string[] = [];
  for (const dir of (await sys.readdir(projects)) ?? []) {
    const main = join(projects, dir, `${sessionId}.jsonl`);
    if (!(await sys.exists(main))) continue;
    found.push(main);
    const walk = async (d: string, depth: number): Promise<void> => {
      for (const name of (await sys.readdir(d)) ?? []) {
        const p = join(d, name);
        if (name.endsWith(".jsonl")) found.push(p);
        else if (depth < 3) await walk(p, depth + 1);
      }
    };
    await walk(join(projects, dir, sessionId), 0);
  }
  return found;
}

export async function estimateSessionCost(sys: Sys, config: Config, sessionId: string, sessionModel: Model): Promise<Estimate> {
  const byId = Object.fromEntries(MODELS.map((m) => [MODEL_IDS[m], m])) as Record<string, Model>;
  const files = await transcripts(sys, sessionId);
  const messages = new Map<string, { model: string; usage: Record<string, any> }>();
  for (const f of files) {
    for (const line of ((await sys.readFile(f)) ?? "").split("\n")) {
      if (!line.includes('"assistant"')) continue;
      try {
        const e = JSON.parse(line) as { type?: string; message?: { id?: string; model?: string; usage?: Record<string, any> } };
        // Streaming writes one message as several entries with the same id and usage: count it once.
        if (e.type === "assistant" && e.message?.usage && e.message.id) {
          messages.set(e.message.id, { model: e.message.model ?? "", usage: e.message.usage });
        }
      } catch {
        // a partly written last line
      }
    }
  }
  const unpriced = new Set<string>();
  let usd = 0;
  for (const { model, usage } of messages.values()) {
    const known = byId[model];
    if (!known && model !== "<synthetic>") unpriced.add(model);
    if (model === "<synthetic>") continue; // local messages, no API call
    usd += messageCost(usage, config.prices[known ?? sessionModel]);
  }
  return { usd: Math.round(usd * 10_000) / 10_000, found: files.length > 0, unpriced: [...unpriced] };
}
