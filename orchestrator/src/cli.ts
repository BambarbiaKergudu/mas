#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { formatResults, runChecks } from "./doctor.js";
import { realSys, type Sys } from "./sys.js";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

/** dist/cli.js → orchestrator/ → mas repo root. */
const MAS_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const HELP = `mas ${pkg.version} — multi-agent system

Usage: mas <command> [options]

Commands:
  doctor      Check tools, Claude/API key setup and GitHub access
  help        Show this help
  version     Show the mas version

More commands (install, init, new, …) are not implemented yet.
See docs/CONCEPT.md section 8.`;

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

export async function run(args: string[], sys: Sys = realSys): Promise<Result> {
  const [command] = args;
  switch (command) {
    case undefined:
    case "help":
    case "-h":
    case "--help":
      return { code: 0, stdout: HELP, stderr: "" };
    case "version":
    case "-v":
    case "--version":
      return { code: 0, stdout: pkg.version, stderr: "" };
    case "doctor": {
      const results = await runChecks({ sys, masRoot: MAS_ROOT });
      const failed = results.some((r) => r.level === "fail");
      return { code: failed ? 1 : 0, stdout: formatResults(results), stderr: "" };
    }
    default:
      return {
        code: 1,
        stdout: "",
        stderr: `mas: unknown command '${command}'. Run 'mas help'.`,
      };
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { code, stdout, stderr } = await run(process.argv.slice(2));
  if (stdout) console.log(stdout);
  if (stderr) console.error(stderr);
  process.exitCode = code;
}
