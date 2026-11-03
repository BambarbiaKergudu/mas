#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { formatResults, runChecks } from "./doctor.js";
import { init } from "./init.js";
import type { Ask } from "./prompt.js";
import { approve, reject, status } from "./approve.js";
import { continueFeature } from "./continue.js";
import { install, type Io } from "./install.js";
import { newFeature } from "./new.js";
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
  init        Set up the current project: writes .agents/project.yaml
              --default  accept the detected values without asking
  new <name>  Create a feature: branch feat/<id>-<name>, feature folder, state.yaml
              --phases design,testing,…  optional phases (mandatory ones are always on)
              --tracks fe,be  --budget 8  --request "what it should do"
              --default  take defaults for everything not given
  continue [feature]
              Run the feature's phases from where it stopped (default: the feature
              of the current feat/ branch). So far Intake, Clarify, Design and Planning can run.
  approve [feature]
              Approve what the feature waits for (e.g. requirements); it then goes on
  reject "what to change" [feature]
              Send the phase back with your comment (kept as USER_REJECTION-NNN)
  status [feature]
              Phase, status, spending and what to do next
  doctor      Check tools, Claude/API key setup and GitHub access
  help        Show this help
  version     Show the mas version

More commands (answer, step, costs, …) are not implemented yet.
See docs/CONCEPT.md section 8.`;

export interface Env {
  sys: Sys;
  io: Io;
  masRoot: string;
  /** Interactive questions; absent when stdin is not a terminal. */
  ask?: Ask;
}

/**
 * Asks on the terminal through one line reader per mas process. Lines are queued, so answers
 * typed ahead or pasted together are not lost. Ctrl-C / Ctrl-D answer null.
 */
function terminalAsk(): Ask & { close(): void } {
  let rl: ReturnType<typeof createInterface> | undefined;
  let closed = false;
  const lines: string[] = [];
  let waiting: ((line: string | null) => void) | undefined;
  const deliver = (line: string | null) => {
    const w = waiting;
    waiting = undefined;
    w?.(line);
  };
  const ask = (question: string): Promise<string | null> => {
    if (!rl) {
      rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.on("line", (l) => (waiting ? deliver(l) : lines.push(l)));
      rl.on("SIGINT", () => rl?.close());
      rl.on("close", () => {
        closed = true;
        deliver(null);
      });
    }
    process.stdout.write(question);
    if (lines.length) return Promise.resolve(lines.shift() as string);
    if (closed) return Promise.resolve(null);
    return new Promise((resolve) => (waiting = resolve));
  };
  return Object.assign(ask, { close: () => rl?.close() });
}

const terminal = process.stdin.isTTY ? terminalAsk() : undefined;

const defaultEnv: Env = {
  sys: realSys,
  io: { out: (l) => console.log(l), err: (l) => console.error(l) },
  masRoot: MAS_ROOT,
  ask: terminal,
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
    case "new": {
      let parsed;
      try {
        parsed = parseArgs({
          args: args.slice(1),
          allowPositionals: true,
          options: {
            phases: { type: "string" },
            tracks: { type: "string" },
            budget: { type: "string" },
            request: { type: "string" },
            default: { type: "boolean" },
          },
        });
      } catch (e) {
        io.err(`mas new: ${(e as Error).message}`);
        return 1;
      }
      const { values, positionals } = parsed;
      if (positionals.length !== 1) {
        io.err('mas new: give one feature name, e.g. mas new password-reset (quote names with spaces).');
        return 1;
      }
      const config = await configOrReport(env);
      if (!config) return 1;
      return newFeature({ sys, masRoot, config }, io, env.ask, {
        name: positionals[0] as string,
        phases: values.phases,
        tracks: values.tracks,
        budget: values.budget,
        request: values.request,
        useDefaults: values.default ?? false,
      });
    }
    case "continue": {
      const rest = args.slice(1);
      if (rest.length > 1 || rest.some((a) => a.startsWith("-"))) {
        io.err("mas continue: usage: mas continue [feature]");
        return 1;
      }
      const config = await configOrReport(env);
      if (!config) return 1;
      return continueFeature({ sys, masRoot, config }, io, env.ask, { feature: rest[0] });
    }
    case "approve":
    case "status": {
      const rest = args.slice(1);
      if (rest.length > 1 || rest.some((a) => a.startsWith("-"))) {
        io.err(`mas ${command}: usage: mas ${command} [feature]`);
        return 1;
      }
      const config = await configOrReport(env);
      if (!config) return 1;
      const ctx = { sys, masRoot, config };
      return command === "approve" ? approve(ctx, io, env.ask, rest[0]) : status(ctx, io, rest[0]);
    }
    case "reject": {
      const rest = args.slice(1);
      if (rest.length < 1 || rest.length > 2 || rest.some((a) => a.startsWith("-"))) {
        io.err('mas reject: usage: mas reject "what to change" [feature]');
        return 1;
      }
      const config = await configOrReport(env);
      if (!config) return 1;
      return reject({ sys, masRoot, config }, io, env.ask, { comment: rest[0] as string, feature: rest[1] });
    }
    case "init": {
      const flags = args.slice(1);
      const bad = flags.find((f) => f !== "--default");
      if (bad) {
        io.err(`mas init: unknown option '${bad}'. Usage: mas init [--default]`);
        return 1;
      }
      const config = await configOrReport(env);
      if (!config) return 1;
      return init({ sys, masRoot, config }, io, env.ask, { useDefaults: flags.length > 0 });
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
  terminal?.close(); // the open line reader would keep the process alive
}
