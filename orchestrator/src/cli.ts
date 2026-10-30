#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const HELP = `mas ${pkg.version} — multi-agent system

Usage: mas <command> [options]

Commands:
  help        Show this help
  version     Show the mas version

More commands (install, doctor, init, new, …) are not implemented yet.
See docs/CONCEPT.md section 8.`;

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

export function run(args: string[]): Result {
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
    default:
      return {
        code: 1,
        stdout: "",
        stderr: `mas: unknown command '${command}'. Run 'mas help'.`,
      };
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { code, stdout, stderr } = run(process.argv.slice(2));
  if (stdout) console.log(stdout);
  if (stderr) console.error(stderr);
  process.exitCode = code;
}
