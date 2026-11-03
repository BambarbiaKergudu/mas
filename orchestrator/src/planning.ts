import { parse } from "yaml";
import { COMPLEXITIES } from "./config.js";
import { documentSections } from "./phases.js";
import { TRACKS, type Track } from "./project.js";

// Checks of plan.md and the contributions beyond their templates (CONCEPT.md sections 4.3, 5, 7.7).

export interface Task {
  id: string;
  title: string;
  track: string;
  complexity: string;
  reason: string;
  covers: string[];
}

const ID = /\b(?:REQUIREMENTS|SECURITY_REQUIREMENTS|TEST_CASES)-\d+\b/g;

/** IDs defined in a document as `### PREFIX-n` headings, in order. */
export function definedIds(doc: string, prefix: string): string[] {
  return [...doc.matchAll(new RegExp(`^###\\s+(${prefix}-\\d+)\\b`, "gm"))].map((m) => m[1] as string);
}

/** Problems with the numbering of `### PREFIX-n` headings: must be 1…n without gaps or repeats. */
export function numberingProblems(file: string, ids: string[]): string[] {
  const nums = ids.map((id) => Number(id.split("-").pop()));
  const expected = nums.map((_, i) => i + 1);
  return nums.join() === expected.join() ? [] : [`${file}: IDs must be numbered 1…${nums.length} without gaps (found ${ids.join(", ")})`];
}

export function parseTasks(plan: string): Task[] {
  const tasks: Task[] = [];
  const blocks = plan.replace(/<!--[\s\S]*?-->/g, "").split(/^(?=###? )/m);
  for (const block of blocks) {
    const head = /^### (TASKS-\d+)\s*·\s*(.+)$/m.exec(block);
    if (!head) continue;
    const fields = /^Track:\s*(\S+)\s*·\s*Complexity:\s*(\S+)\s*(?:—|–|-{1,2})\s*(.*)$/m.exec(block);
    const covers = /^Covers:\s*(.*)$/m.exec(block);
    tasks.push({
      id: head[1] as string,
      title: (head[2] as string).trim(),
      track: fields?.[1] ?? "",
      complexity: fields?.[2] ?? "",
      reason: (fields?.[3] ?? "").trim(),
      covers: covers ? [...(covers[1] as string).matchAll(ID)].map((m) => m[0]) : [],
    });
  }
  return tasks;
}

/** The ```yaml tracks block: track → globs, or a problem. */
export function parseTrackBlock(plan: string): { tracks?: Record<string, unknown>; problem?: string } {
  const blocks = [...plan.replace(/<!--[\s\S]*?-->/g, "").matchAll(/^```yaml tracks[ \t]*\n([\s\S]*?)^```/gm)];
  if (blocks.length !== 1) return { problem: `plan.md: needs exactly one \`\`\`yaml tracks block in "## Track ownership" (found ${blocks.length})` };
  try {
    const tracks = parse(blocks[0]?.[1] ?? "") as unknown;
    if (typeof tracks !== "object" || tracks === null || Array.isArray(tracks)) return { problem: "plan.md: the tracks block must map tracks to folder globs" };
    return { tracks: tracks as Record<string, unknown> };
  } catch (e) {
    return { problem: `plan.md: the tracks block is not valid YAML (${(e as Error).message.split("\n")[0]})` };
  }
}

export interface Contribution {
  file: string;
  text: string;
  /** ID prefix the plan must cover, e.g. TEST_CASES; absent for notes. */
  ids?: string;
}

/** Checks a contribution beyond its template: ID files define at least one ID, numbered without gaps. */
export function checkContribution(c: Contribution, requirements: string): string[] {
  if (!c.ids) return [];
  const ids = definedIds(c.text, c.ids);
  if (!ids.length) return [`${c.file}: defines no ${c.ids} (### ${c.ids}-1 · …)`];
  const problems = numberingProblems(c.file, ids);
  if (c.ids === "TEST_CASES") {
    const known = new Set(definedIds(requirements, "REQUIREMENTS"));
    for (const block of c.text.split(/^(?=### )/m)) {
      const id = /^### (TEST_CASES-\d+)/.exec(block)?.[1];
      if (!id) continue;
      const verifies = [...(/^Verifies:\s*(.*)$/m.exec(block)?.[1] ?? "").matchAll(/\bREQUIREMENTS-\d+\b/g)].map((m) => m[0]);
      if (!verifies.length) problems.push(`${c.file}: ${id} has no "Verifies: REQUIREMENTS-…" line`);
      for (const v of verifies) if (!known.has(v)) problems.push(`${c.file}: ${id} verifies ${v}, which is not in requirements.md`);
    }
  }
  return problems;
}

/** Checks plan.md against the requirements, the contributions and the feature's tracks. */
export function checkPlan(plan: string, requirements: string, contributions: Contribution[], tracks: readonly Track[]): string[] {
  const problems: string[] = [];
  const tasks = parseTasks(plan);
  if (!tasks.length) return ["plan.md: no tasks (### TASKS-1 · …)"];
  problems.push(...numberingProblems("plan.md", tasks.map((t) => t.id)));

  const required = definedIds(requirements, "REQUIREMENTS");
  const contributed = contributions.flatMap((c) => (c.ids ? definedIds(c.text, c.ids) : []));
  const known = new Set([...required, ...contributed]);
  for (const t of tasks) {
    if (!t.track) {
      problems.push(`plan.md: ${t.id} needs a line "Track: <track> · Complexity: <level> — <reason>"`);
    } else {
      if (!tracks.includes(t.track as Track)) problems.push(`plan.md: ${t.id} has track '${t.track}'; this feature's tracks are ${tracks.join(", ")}`);
      if (!(COMPLEXITIES as readonly string[]).includes(t.complexity)) {
        problems.push(`plan.md: ${t.id} has complexity '${t.complexity}'; use one of ${COMPLEXITIES.join(", ")}`);
      }
      if (!t.reason) problems.push(`plan.md: ${t.id} needs a one-line reason for its complexity`);
    }
    if (!t.covers.length) problems.push(`plan.md: ${t.id} needs a "Covers:" line with the IDs it implements`);
    for (const id of t.covers) if (!known.has(id)) problems.push(`plan.md: ${t.id} covers ${id}, which no input defines`);
  }

  const covered = new Set(tasks.flatMap((t) => t.covers));
  for (const id of required) if (!covered.has(id)) problems.push(`plan.md: ${id} is not covered by any task`);
  const notCovered = documentSections(plan).get("not covered") ?? "";
  const excused = new Set([...notCovered.matchAll(/^\s*[-*]\s*((?:SECURITY_REQUIREMENTS|TEST_CASES)-\d+)\s*:\s*\S/gm)].map((m) => m[1]));
  for (const id of contributed) {
    if (!covered.has(id) && !excused.has(id)) problems.push(`plan.md: ${id} is neither covered by a task nor listed under "## Not covered" with a reason`);
  }

  const block = parseTrackBlock(plan);
  if (block.problem) problems.push(block.problem);
  else {
    const keys = Object.keys(block.tracks ?? {});
    const want = TRACKS.filter((t) => tracks.includes(t));
    if (keys.sort().join() !== [...want].sort().join()) problems.push(`plan.md: the tracks block must list exactly ${want.join(", ")} (found ${keys.join(", ") || "none"})`);
    for (const [t, globs] of Object.entries(block.tracks ?? {})) {
      if (!Array.isArray(globs) || !globs.length || globs.some((g) => typeof g !== "string" || !g.trim())) {
        problems.push(`plan.md: track '${t}' in the tracks block needs a list of folder globs`);
      }
    }
  }

  if (tracks.includes("fe") && tracks.includes("be") && !documentSections(plan).get("api contract")) {
    problems.push('plan.md: "## API contract" is required when both FE and BE tracks run');
  }
  return problems;
}

