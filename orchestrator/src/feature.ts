import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import type { Ctx } from "./doctor.js";
import type { Io } from "./install.js";
import { applyProject, gitRoot, loadProject } from "./project.js";
import { FEATURES_DIR, featureDir, loadState, type State } from "./state.js";
import type { ExecResult, Sys } from "./sys.js";
import { ConfigError } from "./validate.js";

// Finding and opening a feature, shared by mas continue / approve / reject / status.

export interface OpenedFeature {
  root: string;
  /** config.yaml with project.yaml applied. */
  config: Config;
  state: State;
  feature: string;
  /** Absolute feature folder. */
  dir: string;
  /** Project-relative feature folder. */
  rel: string;
  git(...args: string[]): Promise<ExecResult>;
  /** `git status --porcelain` output, "" when clean. */
  dirty(): Promise<string>;
}

/**
 * Finds the feature (named, or the one of the current feat/ branch), switching to its branch when
 * `switchBranch` and the tree is clean. Returns null after reporting a problem.
 */
export async function openFeature(
  ctx: Ctx,
  io: Io,
  command: string,
  name: string | undefined,
  switchBranch: boolean,
): Promise<OpenedFeature | null> {
  const { sys } = ctx;
  const fail = (msg: string) => {
    io.err(`${command}: ${msg}`);
    return null;
  };
  const root = await gitRoot(sys);
  if (!root) return fail("not inside a git repository. Run it in your project.");
  let project;
  try {
    project = await loadProject(sys, root);
  } catch (e) {
    if (e instanceof ConfigError) return fail(e.message);
    throw e;
  }
  if (!project) return fail(`${root} has no .agents/project.yaml. Run mas init first.`);
  const git = (...args: string[]) => sys.exec("git", ["-C", root, ...args]);
  const dirty = async () => (await git("status", "--porcelain")).stdout.trimEnd();

  const branchNow = (await git("branch", "--show-current")).stdout.trim();
  const feature = name ?? /^feat\/(.+)$/.exec(branchNow)?.[1];
  if (!feature) return fail(`not on a feature branch (feat/…). Name the feature: ${command} <feature>.`);
  if (branchNow !== `feat/${feature}`) {
    if (!switchBranch) return fail(`switch to feat/${feature} first (git switch feat/${feature}).`);
    if (await dirty()) return fail(`the working tree is not clean; can't switch to feat/${feature}. Commit or stash first.`);
    const sw = await git("switch", "-q", `feat/${feature}`);
    if (sw.code !== 0) return fail(`no branch feat/${feature}:\n    ${sw.stderr.trim()}`);
    io.out(`Switched to feat/${feature}`);
  }

  let state: State | null;
  try {
    state = await loadState(sys, root, feature);
  } catch (e) {
    if (e instanceof ConfigError) return fail(e.message);
    throw e;
  }
  if (!state) return fail(`${FEATURES_DIR}/${feature}/state.yaml not found.`);
  return {
    root, config: applyProject(ctx.config, project), state, feature,
    dir: featureDir(root, feature), rel: `${FEATURES_DIR}/${feature}`, git, dirty,
  };
}

function lockFile(dir: string): string {
  return join(dir, "runs/.lock");
}

/** Pid of another running mas holding the feature's lock, or null. */
export async function lockHolder(sys: Sys, dir: string): Promise<number | null> {
  const pid = Number((await sys.readFile(lockFile(dir)))?.trim());
  return pid && pid !== sys.pid && sys.isRunning(pid) ? pid : null;
}

/** Takes the lock (a stale one is taken over); false when another mas holds it. */
export async function takeLock(sys: Sys, dir: string): Promise<boolean> {
  if (await lockHolder(sys, dir)) return false;
  await sys.mkdir(dirname(lockFile(dir)));
  await sys.writeFile(lockFile(dir), `${sys.pid}\n`);
  return true;
}

export async function releaseLock(sys: Sys, dir: string): Promise<void> {
  await sys.remove(lockFile(dir));
}

/** A macOS notification whenever mas waits for you (CONCEPT.md section 7.6); never fails. */
export async function notify(sys: Sys, config: Config, message: string): Promise<void> {
  if (config.defaults.notify !== "macos") return;
  const text = message.split("\n")[0]?.replace(/["\\]/g, "'").slice(0, 200) ?? "";
  await sys.exec("osascript", ["-e", `display notification "${text}" with title "mas"`]);
}
