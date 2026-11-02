import { join } from "node:path";
import { Document, isCollection } from "yaml";
import { PHASES, type Phase } from "./config.js";
import { TRACKS, type Track } from "./project.js";
import type { Sys } from "./sys.js";
import { ConfigError, Validator, parseYaml } from "./validate.js";

// <project>/.agents/features/<id>/state.yaml — written ONLY by the orchestrator (CONCEPT.md section 7.2).

export const FEATURES_DIR = ".agents/features";
export const STATUSES = ["running", "waiting_approval", "waiting_answer", "paused", "stopped", "done"] as const;
export type Status = (typeof STATUSES)[number];

export interface HistoryEntry {
  phase: Phase;
  run: string;
  result: string;
  findings?: string[];
  at: string;
}

export interface State {
  /** `<id>-<name>`, e.g. 0002-password-reset; also the folder name. */
  feature: string;
  /** mas repo commit at `mas new`; `mas continue` warns when it changed. */
  mas_version: string;
  created: string;
  base_branch: string;
  branch: string;
  mode: "auto" | "manual";
  /** Picked phases in workflow order; every other phase is skipped. */
  phases: Phase[];
  skipped: Phase[];
  tracks: Track[];
  current: Phase;
  status: Status;
  counters: { major_retries: number; minor_rounds: number };
  phase_counters: { format_fixes: number; blockers: number; refusals: number };
  rejections: { requirements: number; design_plan: number; acceptance: number };
  budget_usd: number;
  spent_usd: number;
  history: HistoryEntry[];
}

export function featureDir(root: string, feature: string): string {
  return join(root, FEATURES_DIR, feature);
}

/** state.yaml text in CONCEPT.md section 7.2 order; lists, counters and history entries on one line. */
export function renderState(s: State): string {
  const doc = new Document(s);
  for (const key of ["phases", "skipped", "tracks", "counters", "phase_counters", "rejections"]) {
    const node = doc.get(key, true);
    if (isCollection(node)) node.flow = true;
  }
  const history = doc.get("history", true);
  if (isCollection(history)) {
    for (const entry of history.items) if (isCollection(entry)) entry.flow = true;
  }
  return `# Written only by mas. Do not edit by hand (CONCEPT.md section 7.2).\n${doc.toString({ lineWidth: 0 })}`;
}

export async function loadState(sys: Sys, root: string, feature: string): Promise<State | null> {
  const file = join(featureDir(root, feature), "state.yaml");
  const text = await sys.readFile(file);
  return text === null ? null : parseState(text, file);
}

export function parseState(text: string, file = "state.yaml"): State {
  const raw = parseYaml(text, file);
  const v = new Validator();
  const o = v.obj(raw, "", [
    "feature", "mas_version", "created", "base_branch", "branch", "mode", "phases", "skipped", "tracks",
    "current", "status", "counters", "phase_counters", "rejections", "budget_usd", "spent_usd", "history",
  ]);
  const count = (x: unknown, p: string) => v.num(x, p, (n) => Number.isInteger(n) && n >= 0, "a whole number ≥ 0");
  const counts = <K extends string>(x: unknown, p: string, keys: readonly K[]) => {
    const c = v.obj(x, p, keys);
    return Object.fromEntries(keys.map((k) => [k, count(c[k], `${p}.${k}`)])) as Record<K, number>;
  };
  const phase = (x: unknown, p: string) => v.oneOf(x, p, PHASES);
  const state: State = {
    feature: v.str(o.feature, "feature"),
    mas_version: v.str(o.mas_version, "mas_version"),
    created: v.str(o.created, "created"),
    base_branch: v.str(o.base_branch, "base_branch"),
    branch: v.str(o.branch, "branch"),
    mode: v.oneOf(o.mode, "mode", ["auto", "manual"] as const),
    phases: v.list(o.phases, "phases", phase),
    skipped: v.list(o.skipped, "skipped", phase),
    tracks: v.list(o.tracks, "tracks", (x, p) => v.oneOf(x, p, TRACKS)),
    current: phase(o.current, "current"),
    status: v.oneOf(o.status, "status", STATUSES),
    counters: counts(o.counters, "counters", ["major_retries", "minor_rounds"] as const),
    phase_counters: counts(o.phase_counters, "phase_counters", ["format_fixes", "blockers", "refusals"] as const),
    rejections: counts(o.rejections, "rejections", ["requirements", "design_plan", "acceptance"] as const),
    budget_usd: v.num(o.budget_usd, "budget_usd", (n) => n > 0, "a positive number"),
    spent_usd: v.num(o.spent_usd, "spent_usd", (n) => n >= 0, "a number ≥ 0"),
    history: v.list(o.history, "history", (x, p) => {
      const h = v.obj(x, p, ["phase", "run", "result", "at"], ["findings"]);
      return {
        phase: phase(h.phase, `${p}.phase`),
        run: v.str(h.run, `${p}.run`),
        result: v.str(h.result, `${p}.result`),
        ...(h.findings !== undefined && { findings: v.list(h.findings, `${p}.findings`, (f, q) => v.str(f, q)) }),
        at: v.str(h.at, `${p}.at`),
      };
    }),
  };
  if (state.phases.length && !state.phases.includes(state.current)) v.fail("current", `'${state.current}' is not a picked phase`);
  if (v.problems.length) throw new ConfigError(file, v.problems);
  return state;
}
