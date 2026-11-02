#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { formatResults, runChecks } from "./doctor.js";
import { install, type Io } from "./install.js";
import { realSys, type Sys } from "./sys.js";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

/** dist/cli.js → orchestrator/ → mas repo root. */
const MAS_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const HELP = `mas ${pkg.version} — multi-agent system

Usage: mas <command> [options]

Commands:
  install     Set up mas on this machine (checks, build, link, knowledge base)
  doctor      Check tools, Claude/API key setup and GitHub access
  help        Show this help
  version     Show the mas version

More commands (init, new, …) are not implemented yet.
See docs/CONCEPT.md section 8.`;

export interface Env {
  sys: Sys;
  io: Io;
  masRoot: string;
}

const defaultEnv: Env = {
  sys: realSys,
  io: { out: (l) => console.log(l), err: (l) => console.error(l) },
  masRoot: MAS_ROOT,
};

/** Runs one mas command and returns its exit code. */
export async function run(args: string[], env: Env = defaultEnv): Promise<number> {
  const { sys, io, masRoot } = env;
  const [command] = args;
  switch (command) {
    case undefined:
    case "help":
    case "-h":
    case "--help":
      io.out(HELP);
      return 0;
    case "version":
    case "-v":
    case "--version":
      io.out(pkg.version);
      return 0;
    case "doctor": {
      const config = await configOrReport(env);
      if (!config) return 1;
      const results = await runChecks({ sys, masRoot, config });
      io.out(formatResults(results));
      return results.some((r) => r.level === "fail") ? 1 : 0;
    }
    case "install": {
      const config = await configOrReport(env);
      if (!config) return 1;
      return install({ sys, masRoot, config }, io);
    }
    default:
      io.err(`mas: unknown command '${command}'. Run 'mas help'.`);
      return 1;
  }
}

/** Loads config.yaml; on a problem prints every error and returns null. */
async function configOrReport({ sys, io, masRoot }: Env): Promise<Config | null> {
  try {
    return await loadConfig(sys, masRoot);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    io.err(`mas: ${e.message}`);
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
