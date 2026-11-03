import { basename, join } from "node:path";
import { PHASES, type Phase } from "./config.js";
import { USER_REJECTIONS, commitPaths, driveFeature, indent } from "./continue.js";
import type { Ctx } from "./doctor.js";
import { lockHolder, openFeature, type OpenedFeature } from "./feature.js";
import type { Io } from "./install.js";
import { PHASE_SPECS, nextPhase } from "./phases.js";
import type { Ask } from "./prompt.js";
import { renderState, type State } from "./state.js";

// `mas approve` / `mas reject "…"`: answers an approval request (CONCEPT.md section 7.6).
// In auto mode the workflow then continues by itself.

/** Rejection counter per phase; phases without one can only be approved. */
export const REJECTION_COUNTER: Partial<Record<Phase, keyof State["rejections"]>> = {
  clarify: "requirements",
  design: "design_plan",
  planning: "design_plan",
  acceptance: "acceptance",
};

async function openWaiting(ctx: Ctx, io: Io, command: string, feature?: string): Promise<OpenedFeature | null> {
  const f = await openFeature(ctx, io, command, feature, false);
  if (!f) return null;
  if (f.state.status !== "waiting_approval") {
    io.err(`${command}: ${f.feature} is not waiting for an approval (status: ${f.state.status}, phase: ${f.state.current}).`);
    return null;
  }
  const holder = await lockHolder(ctx.sys, f.dir);
  if (holder) {
    io.err(`${command}: another mas (pid ${holder}) is running ${f.feature}.`);
    return null;
  }
  return f;
}

function at(ctx: Ctx): string {
  return `${new Date(ctx.sys.now()).toISOString().slice(0, 16)}Z`;
}

async function saveAndGo(ctx: Ctx, io: Io, ask: Ask | undefined, f: OpenedFeature, what: string): Promise<number> {
  await ctx.sys.writeFile(join(f.dir, "state.yaml"), renderState(f.state));
  if (!(await commitPaths(f, io, what, [f.rel]))) return 1;
  io.out(`✓ ${what}`);
  if (f.state.status === "done") return 0;
  return driveFeature(ctx, io, ask, f);
}

export async function approve(ctx: Ctx, io: Io, ask: Ask | undefined, feature?: string): Promise<number> {
  const f = await openWaiting(ctx, io, "mas approve", feature);
  if (!f) return 1;
  const { state } = f;
  const phase = state.current;
  state.history.push({ phase, run: "-", result: "approved", at: at(ctx) });

  // Your rejection comments for this phase are now resolved.
  const rejections = await ctx.sys.readFile(join(f.dir, USER_REJECTIONS));
  if (rejections) {
    const resolved = rejections.replace(
      new RegExp(`^(## USER_REJECTION-\\d+ · major · )open(\\nPhase: ${phase}\\b)`, "gm"),
      "$1verified$2",
    );
    if (resolved !== rejections) await ctx.sys.writeFile(join(f.dir, USER_REJECTIONS), resolved);
  }

  const next = nextPhase(state.phases, phase);
  if (next) {
    state.current = next;
    state.status = "stopped";
  } else {
    state.status = "done";
  }
  return saveAndGo(ctx, io, ask, f, `${phase} approved`);
}

export interface RejectOptions {
  feature?: string;
  comment: string;
}

export async function reject(ctx: Ctx, io: Io, ask: Ask | undefined, opts: RejectOptions): Promise<number> {
  const comment = opts.comment.trim();
  if (!comment) {
    io.err('mas reject: say what to change: mas reject "…"');
    return 1;
  }
  const f = await openWaiting(ctx, io, "mas reject", opts.feature);
  if (!f) return 1;
  const { state, config, sys } = { ...f, sys: ctx.sys };
  const phase = state.current;
  const counter = REJECTION_COUNTER[phase];
  if (!counter) {
    io.err(`mas reject: ${phase} can't be rejected (only ${Object.keys(REJECTION_COUNTER).join(", ")}). Use mas approve.`);
    return 1;
  }
  if (state.rejections[counter] >= config.limits.user_rejections) {
    io.err(
      `mas reject: ${phase} was already rejected ${state.rejections[counter]} times (limit ${config.limits.user_rejections}).\n` +
        "  Approve it, or change the feature by hand; asking continue / restart / cancel is not built yet.",
    );
    return 1;
  }

  // Nothing is deleted: the rejected outputs move to history/<name>.vN.md.
  const moved: string[] = [];
  const history = (await sys.readdir(join(f.dir, "history"))) ?? [];
  await sys.mkdir(join(f.dir, "history"));
  for (const o of PHASE_SPECS[phase]?.outputs ?? []) {
    if (!(await sys.exists(join(f.dir, o.file)))) continue;
    const stem = basename(o.file, ".md");
    const n = Math.max(0, ...history.map((h) => Number(new RegExp(`^${stem}\\.v(\\d+)\\.md$`).exec(h)?.[1] ?? 0))) + 1;
    const to = `history/${stem}.v${n}.md`;
    await sys.rename(join(f.dir, o.file), join(f.dir, to));
    moved.push(to);
  }

  // Your comment becomes a USER_REJECTION finding the next run must address.
  const file = join(f.dir, USER_REJECTIONS);
  const existing = (await sys.readFile(file)) ?? "# Your rejections\n\n<!-- Written by mas reject. Each is fixed by the next run of its phase. -->\n";
  const id = String((existing.match(/^## USER_REJECTION-\d+/gm)?.length ?? 0) + 1).padStart(3, "0");
  await sys.mkdir(join(f.dir, "reports"));
  await sys.writeFile(
    file,
    `${existing.trimEnd()}\n\n## USER_REJECTION-${id} · major · open\nPhase: ${phase}${moved.length ? ` · rejected version: ${moved.join(", ")}` : ""}\n\n${comment}\n`,
  );

  state.rejections[counter]++;
  state.history.push({ phase, run: "-", result: "rejected", findings: [`USER_REJECTION-${id}`], at: at(ctx) });
  state.status = "stopped";
  io.out(`USER_REJECTION-${id}: ${phase} goes again (rejection ${state.rejections[counter]}/${config.limits.user_rejections}).`);
  if (moved.length) io.out(indent(`kept: ${moved.join(", ")}`));
  return saveAndGo(ctx, io, ask, f, `${phase} rejected (USER_REJECTION-${id})`);
}

const MARK = { done: "✓", current: "▶", next: "·", skipped: "–" } as const;

export async function status(ctx: Ctx, io: Io, feature?: string): Promise<number> {
  const f = await openFeature(ctx, io, "mas status", feature, false);
  if (!f) return 1;
  const { state } = f;
  const holder = await lockHolder(ctx.sys, f.dir);
  const shown = holder ? `running (pid ${holder})` : state.status.replace("_", " ");
  io.out(`${state.feature} · ${state.branch} · ${shown}`);
  io.out(`budget: $${state.spent_usd.toFixed(2)} of $${state.budget_usd} · tracks: ${state.tracks.join(", ")} · mode: ${state.mode}\n`);
  const at = PHASES.indexOf(state.current);
  for (const p of PHASES) {
    const kind = !state.phases.includes(p) ? "skipped" : p === state.current ? (state.status === "done" ? "done" : "current") : PHASES.indexOf(p) < at ? "done" : "next";
    io.out(`  ${MARK[kind]} ${p}${kind === "current" ? `  ← ${shown}` : ""}`);
  }
  const recent = state.history.slice(-5);
  if (recent.length) {
    io.out("\nRecent:");
    for (const h of recent) io.out(`  ${h.at}  ${h.phase}  ${h.run}  ${h.result}${h.findings?.length ? `  ${h.findings.join(", ")}` : ""}`);
  }
  const next: Partial<Record<State["status"], string>> = {
    waiting_approval: `mas approve, or mas reject "what to change"`,
    waiting_answer: "answer the BLOCKER (mas answer is not built yet)",
    paused: "mas continue",
    stopped: "mas continue",
  };
  if (!holder && next[state.status]) io.out(`\nNext: ${next[state.status]}`);
  return 0;
}
