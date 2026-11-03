import { join } from "node:path";
import type { Phase, Role } from "./config.js";
import type { Agent, OutputSpec } from "./phases.js";
import type { Track } from "./project.js";
import type { Sys } from "./sys.js";

// Prompt assembly (CONCEPT.md section 2.1):
//   AGENTS.md + roles/<role>.md            → appended to Claude Code's system prompt
//   phases/<phase>.md + templates + task   → the prompt
// mas rules are added per run, never placed in ~/.claude.

export interface TaskContext {
  feature: string;
  phase: Phase;
  agent: Agent;
  /** Step of a phase with contributors: draft, contribute or merge. */
  step?: string;
  roles: Role[];
  tracks: Track[];
  /** Project-relative paths. */
  inputs: string[];
  /** Project-relative staging folder of this run. */
  staging: string;
  outputs: OutputSpec[];
}

export interface Prompt {
  system: string;
  prompt: string;
}

export class MissingInstructions extends Error {}

export async function assemblePrompt(sys: Sys, masRoot: string, task: TaskContext): Promise<Prompt> {
  const read = async (rel: string) => {
    const text = await sys.readFile(join(masRoot, rel));
    if (text === null) throw new MissingInstructions(`${join(masRoot, rel)} is missing`);
    return text.trim();
  };
  const system = [await read("AGENTS.md"), await read(`roles/${task.agent}.md`)].join("\n\n---\n\n");

  const templates: string[] = [];
  for (const t of [...new Set(task.outputs.map((o) => o.template))]) {
    templates.push(`## Template: ${t}\n\n\`\`\`markdown\n${await read(`templates/${t}`)}\n\`\`\``);
  }
  const prompt = [
    await read(`phases/${task.phase}.md`),
    taskSection(task),
    `# Templates\n\nFollow these exactly: keep every "## " heading, fill each section, drop the HTML comments.\n\n${templates.join("\n\n")}`,
  ].join("\n\n---\n\n");
  return { system, prompt };
}

export function taskSection(t: TaskContext): string {
  const outputs = t.outputs.map((o) => `- \`${t.staging}/${o.file}\` (template: ${o.template})`);
  return `# Your task

- Feature: \`${t.feature}\` · phase: **${t.phase}**${t.step ? ` · step: **${t.step}**` : ""} · your role: **${t.agent}**
- Roles taking part in this feature: ${t.roles.join(", ")}
- Tracks: ${t.tracks.join(", ")}

## Inputs
${t.inputs.map((i) => `- \`${i}\``).join("\n")}
- The project itself (read what the task needs).

## Outputs
Write exactly these files, and nothing else anywhere:
${outputs.join("\n")}

When the files are written, reply with one line saying so. Don't repeat their content.`;
}
