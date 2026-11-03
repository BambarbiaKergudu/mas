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

/** Who runs a phase: a role (headless), or the interactive Clarify session (roles/clarify.md). */
export type Agent = Role | "clarify";

export interface PhaseSpec {
  agent: Agent;
  /** A real Claude Code session in your terminal instead of a headless run. */
  interactive?: boolean;
  /** Paths inside the feature folder the agent must read. */
  inputs: string[];
  /** Inputs given only when they exist (e.g. design.md when Design was picked). */
  optionalInputs?: string[];
  outputs: OutputSpec[];
  /**
   * Contributions (CONCEPT.md section 4.3): the agent drafts, each participating contributor writes
   * its file, then the agent merges. Who contributes is config.yaml's `contributors`, limited to roles
   * taking part in the feature.
   */
  contributions?: Partial<Record<Role, Contribution>>;
  /** Project paths (globs) the agent may change besides its staging folder; committed with the phase. */
  projectWrites?: string[];
}

export interface Contribution extends OutputSpec {
  /** ID prefix the owner must cover (e.g. TEST_CASES); absent for plain notes. */
  ids?: string;
}

/** Phases the runner can run so far. */
export const PHASE_SPECS: Partial<Record<Phase, PhaseSpec>> = {
  intake: { agent: "architect", inputs: ["request.md"], outputs: [{ file: "brief.md", template: "brief.md" }] },
  clarify: {
    agent: "clarify",
    interactive: true,
    inputs: ["request.md", "brief.md"],
    outputs: [{ file: "requirements.md", template: "requirements.md" }],
    // /mas:grill-with-docs keeps the glossary and ADRs up to date (skills/domain-modeling).
    projectWrites: ["GLOSSARY.md", "GLOSSARY-MAP.md", "**/GLOSSARY.md", "docs/adr/**", "**/docs/adr/**"],
  },
  design: {
    agent: "ux",
    inputs: ["request.md", "brief.md", "requirements.md"],
    outputs: [{ file: "design.md", template: "design.md" }],
  },
  planning: {
    agent: "architect",
    inputs: ["request.md", "brief.md", "requirements.md"],
    optionalInputs: ["design.md"],
    outputs: [{ file: "plan.md", template: "plan.md" }],
    contributions: {
      security: { file: "contrib/security.md", template: "contrib/security.md", ids: "SECURITY_REQUIREMENTS" },
      qa: { file: "contrib/test-plan.md", template: "contrib/test-plan.md", ids: "TEST_CASES" },
      ux: { file: "contrib/ux.md", template: "contrib/notes.md" },
      devops: { file: "contrib/devops.md", template: "contrib/notes.md" },
    },
  },
};

/** Contributors who take part in this run of a phase, in config.yaml order. */
export function contributorsFor(config: Config, phase: Phase, phases: readonly Phase[]): Role[] {
  const spec = PHASE_SPECS[phase];
  const taking = new Set(participatingRoles(config, phases));
  return config.phases[phase].contributors.filter((r) => taking.has(r) && spec?.contributions?.[r]);
}

/** Every run also writes its lessons (AGENTS.md). One file per agent and phase, so no run overwrites another. */
export function lessonsOutput(agent: Agent, phase: Phase): OutputSpec {
  return { file: agent === phase ? `lessons/${phase}.md` : `lessons/${agent}-${phase}.md`, template: "lessons.md" };
}

export function allOutputs(spec: PhaseSpec, phase: Phase): OutputSpec[] {
  return [...spec.outputs, lessonsOutput(spec.agent, phase)];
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
