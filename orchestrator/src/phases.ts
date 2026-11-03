import { join } from "node:path";
import { PHASES, ROLES, type Config, type Phase, type Role } from "./config.js";
import type { Sys } from "./sys.js";

// What each phase reads and writes (CONCEPT.md sections 4 and 5), and how outputs are validated.
// Instructions for the agent live in phases/<phase>.md; paths and checks live here, so they are
// defined once and the prompt's task section is generated from them.

export interface OutputSpec {
  /** Path inside the feature folder (and inside the run's staging folder). */
  file: string;
  /** File in templates/. */
  template: string;
}

export interface PhaseSpec {
  role: Role;
  /** Paths inside the feature folder the agent must read. */
  inputs: string[];
  outputs: OutputSpec[];
}

/** Phases the runner can run so far. */
export const PHASE_SPECS: Partial<Record<Phase, PhaseSpec>> = {
  intake: { role: "architect", inputs: ["request.md"], outputs: [{ file: "brief.md", template: "brief.md" }] },
};

/** Every run also writes its lessons (AGENTS.md). One file per role and phase, so no run overwrites another. */
export function lessonsOutput(role: Role, phase: Phase): OutputSpec {
  return { file: `lessons/${role}-${phase}.md`, template: "lessons.md" };
}

export function allOutputs(spec: PhaseSpec, phase: Phase): OutputSpec[] {
  return [...spec.outputs, lessonsOutput(spec.role, phase)];
}

/**
 * Roles taking part in a feature: owners of picked phases, plus contributors whose own phase is
 * picked (CONCEPT.md section 3, participation rule).
 */
export function participatingRoles(config: Config, phases: readonly Phase[]): Role[] {
  const owners = new Set<Role>();
  for (const p of phases) {
    const o = config.phases[p].owner;
    for (const r of Array.isArray(o) ? o : [o]) if ((ROLES as readonly string[]).includes(r)) owners.add(r as Role);
  }
  const roles = new Set(owners);
  for (const p of phases) for (const c of config.phases[p].contributors) if (owners.has(c)) roles.add(c);
  return ROLES.filter((r) => roles.has(r));
}

export function nextPhase(phases: readonly Phase[], current: Phase): Phase | null {
  const order = PHASES.filter((p) => phases.includes(p));
  return order[order.indexOf(current) + 1] ?? null;
}

export interface Section {
  heading: string;
  optional: boolean;
}

/** `## ` headings of a template; a heading ending in "(optional)" is optional. */
export function templateSections(template: string): Section[] {
  return [...template.matchAll(/^## (.+?)\s*$/gm)].map((m) => {
    const text = m[1] as string;
    const optional = /\(optional\)$/i.test(text);
    return { heading: optional ? text.replace(/\s*\(optional\)$/i, "") : text, optional };
  });
}

/** Body of each `## ` section of a document, without HTML comments, keyed by lower-case heading. */
export function documentSections(doc: string): Map<string, string> {
  const sections = new Map<string, string>();
  const parts = doc.replace(/<!--[\s\S]*?-->/g, "").split(/^## /m).slice(1);
  for (const part of parts) {
    const nl = part.indexOf("\n");
    const heading = (nl === -1 ? part : part.slice(0, nl)).trim().replace(/\s*\(optional\)$/i, "");
    sections.set(heading.toLowerCase(), nl === -1 ? "" : part.slice(nl + 1).trim());
  }
  return sections;
}

export interface Validation {
  problems: string[];
  /** Text of a non-empty BLOCKER section in any output. */
  blocker?: string;
}

/** Checks the outputs in a staging folder against their templates (CONCEPT.md section 7.3, step 6). */
export async function validateOutputs(sys: Sys, staging: string, templatesDir: string, outputs: OutputSpec[]): Promise<Validation> {
  const problems: string[] = [];
  let blocker: string | undefined;
  for (const out of outputs) {
    const doc = await sys.readFile(join(staging, out.file));
    if (doc === null) {
      problems.push(`${out.file}: missing`);
      continue;
    }
    const template = (await sys.readFile(join(templatesDir, out.template))) ?? "";
    const sections = documentSections(doc);
    for (const s of templateSections(template)) {
      const body = sections.get(s.heading.toLowerCase());
      if (body === undefined) {
        if (!s.optional) problems.push(`${out.file}: missing section "## ${s.heading}"`);
      } else if (!body && !s.optional) {
        problems.push(`${out.file}: section "## ${s.heading}" is empty`);
      }
    }
    const b = sections.get("blocker");
    if (b) blocker = b;
  }
  return { problems, blocker };
}
