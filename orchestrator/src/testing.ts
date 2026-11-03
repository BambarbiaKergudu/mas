// Test helper: an in-memory machine. Not used by the CLI itself.
import { readFileSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseConfig } from "./config.js";
import type { ExecResult, FileInfo, SpawnOptions, Sys } from "./sys.js";

export const HOME = "/Users/me";
export const ROOT = "/Users/me/Development/mas";
export const CLAUDE = "/Users/me/.local/bin/claude";

/** The real config.yaml from the repo, so tests also prove it is valid. */
export const CONFIG_TEXT = readFileSync(new URL("../../config.yaml", import.meta.url), "utf8");
export const CONFIG = parseConfig(CONFIG_TEXT, HOME);
export const WRAPPER = CONFIG.claude.command;
export const PREFLIGHT = CONFIG.claude.preflight;
export const KB = CONFIG.knowledgeBase.path;
export const KB_REMOTE = CONFIG.knowledgeBase.remote;

/** Instruction files from the repo (AGENTS.md, roles/, phases/, templates/, tools/mcp.json), keyed by ROOT path. */
export function masFiles(): Record<string, string> {
  const repo = new URL("../../", import.meta.url);
  const out: Record<string, string> = {};
  const add = (rel: string) => (out[`${ROOT}/${rel}`] = readFileSync(new URL(rel, repo), "utf8"));
  add("AGENTS.md");
  add("tools/mcp.json");
  for (const dir of ["roles", "phases", "templates", "templates/contrib"]) {
    for (const f of readdirSync(new URL(`${dir}/`, repo))) if (f.endsWith(".md") && f !== "README.md") add(`${dir}/${f}`);
  }
  return out;
}

/** A stream-json line. */
export const event = (e: Record<string, unknown>) => JSON.stringify(e);

export interface FakeMachine extends Sys {
  /** Responses keyed by the full command line, e.g. "git --version". */
  execs: Record<string, ExecResult>;
  /** Every exec call, as "cwd$ cmd args". */
  calls: string[];
  files: Record<string, string>;
  stats: Record<string, FileInfo>;
  /** path → target, for realpath and symlinks. */
  links: Record<string, string>;
  /** Answers before `execs`, for responses that change over time; undefined = fall through. */
  onExec?: (line: string, cwd?: string) => ExecResult | undefined;
  /** Plays a spawned command (e.g. a Claude run); returns its exit code. Default: not found. */
  onSpawn: (cmd: string, args: string[], opts: SpawnOptions) => Promise<number>;
  spawned: { cmd: string; args: string[]; cwd?: string }[];
  /** Plays an interactive command (e.g. the Clarify session); returns its exit code. Default: not found. */
  onInteractive: (cmd: string, args: string[]) => Promise<number>;
  interactive: { cmd: string; args: string[]; cwd?: string }[];
  /** Process ids reported as running. */
  running: Set<number>;
}

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });
const DIR: FileInfo = { uid: 501, mode: 0o755, isDirectory: true };

/** A machine where every doctor check passes; tests override single pieces. */
export function healthyMachine(): FakeMachine {
  const execs: Record<string, ExecResult> = {
    "npm --version": ok("11.20.0"),
    "git --version": ok("git version 2.39.5 (Apple Git-154)"),
    "gitleaks version": ok("8.30.0"),
    "osv-scanner --version": ok("osv-scanner version: 2.3.0"),
    "socket --version": ok("1.1.0"),
    "herdr --version": ok("herdr 0.9.1"),
    "semgrep --version": ok("1.140.0"),
    [`${CLAUDE} --version`]: ok("3.1.4 (Claude Code)"),
    [`sudo -n -k ${PREFLIGHT}`]: ok(""),
    [`sudo -n -k ${PREFLIGHT} doctor-test`]: {
      code: 1,
      stdout: "",
      stderr: "sudo: a password is required",
    },
    "security find-generic-password -s anthropic-api-key": ok("keychain: ..."),
    "gh auth status": ok("  - Token: github_pat_*****"),
    "npm ci": ok(""),
    "npm run build": ok(""),
    "git init -b main": ok(""),
    "git add -A": ok(""),
    "git commit -q -m Initialize knowledge base": ok(""),
    [`git ls-remote --heads ${KB_REMOTE}`]: ok("4f2a9c1\trefs/heads/main\n"),
    [`git clone -q ${KB_REMOTE} ${KB}`]: ok(""),
    [`git remote add origin ${KB_REMOTE}`]: ok(""),
    "git push -q -u origin main": ok(""),
    [`git -C ${KB} remote get-url origin`]: ok(`${KB_REMOTE}\n`),
    [`git -C ${KB} status --porcelain --branch`]: ok("## main...origin/main\n"),
  };
  const files: Record<string, string> = {
    [`${ROOT}/config.yaml`]: CONFIG_TEXT,
    [WRAPPER]: `#!/bin/bash\nsudo -n ${PREFLIGHT} || exit 1\nexec ${CLAUDE} "$@"\n`,
    [`${HOME}/.claude/settings.json`]: JSON.stringify({
      apiKeyHelper: "/usr/bin/security find-generic-password -s anthropic-api-key -w",
    }),
    [`${HOME}/.zshrc`]: 'alias claude="/usr/local/bin/safe-claude"\n',
  };
  const stats: Record<string, FileInfo> = {
    [WRAPPER]: { uid: 0, mode: 0o755, isDirectory: false },
    [PREFLIGHT]: { uid: 0, mode: 0o700, isDirectory: false },
    "/usr/bin/osascript": { uid: 0, mode: 0o755, isDirectory: false },
    [`${HOME}/Library/Caches/ms-playwright`]: DIR,
    [`${KB}/.git`]: DIR,
    [KB]: DIR,
  };
  const links: Record<string, string> = {
    [`${HOME}/.local/bin/mas`]: `${ROOT}/bin/mas`,
    [`${ROOT}/bin/mas`]: `${ROOT}/bin/mas`,
  };
  const calls: string[] = [];
  let uuids = 0;
  const m: FakeMachine = {
    execs,
    calls,
    files,
    stats,
    links,
    async exec(cmd, args, opts = {}) {
      const line = [cmd, ...args].join(" ");
      calls.push(`${opts.cwd ?? ""}$ ${line}`);
      return m.onExec?.(line, opts.cwd) ?? execs[line] ?? { code: 127, stdout: "", stderr: "" };
    },
    async stat(p) {
      return stats[p] ?? null;
    },
    async readFile(p) {
      return files[p] ?? null;
    },
    async readdir(dir) {
      const names = new Set<string>();
      for (const p of [...Object.keys(files), ...Object.keys(stats), ...Object.keys(links)]) {
        if (p.startsWith(`${dir}/`)) names.add(p.slice(dir.length + 1).split("/")[0] as string);
      }
      return names.size || stats[dir]?.isDirectory ? [...names].sort() : null;
    },
    async realpath(p) {
      return links[p] ?? null;
    },
    async exists(p) {
      return p in stats || p in files || p in links;
    },
    async mkdir(p) {
      for (let d = p; d !== "/" && !(d in stats); d = dirname(d)) stats[d] = DIR;
    },
    async writeFile(p, content) {
      files[p] = content;
    },
    async appendFile(p, content) {
      files[p] = (files[p] ?? "") + content;
    },
    async rename(from, to) {
      if (!(from in files)) throw new Error(`ENOENT: ${from}`);
      files[to] = files[from] as string;
      delete files[from];
    },
    onSpawn: async () => 127,
    onInteractive: async () => 127,
    interactive: [],
    async runInteractive(cmd, args, opts) {
      m.interactive.push({ cmd, args, cwd: opts.cwd });
      return m.onInteractive(cmd, args);
    },
    spawned: [],
    async spawn(cmd, args, opts) {
      m.spawned.push({ cmd, args, cwd: opts.cwd });
      return m.onSpawn(cmd, args, opts);
    },
    uuid: () => `00000000-0000-4000-8000-${String(++uuids).padStart(12, "0")}`,
    running: new Set<number>(),
    isRunning: (pid) => m.running.has(pid),
    pid: 4242,
    async symlink(target, p) {
      links[p] = links[target] ?? target;
    },
    async remove(p) {
      for (const map of [files, stats, links]) {
        for (const k of Object.keys(map)) if (k === p || k.startsWith(`${p}/`)) delete map[k];
      }
    },
    now: () => Date.parse("2026-11-02T09:30:00Z"),
    env: { PATH: `/opt/homebrew/bin:${HOME}/.local/bin:/usr/bin` },
    home: HOME,
    cwd: HOME,
    nodeVersion: "26.13.0",
  };
  return m;
}
