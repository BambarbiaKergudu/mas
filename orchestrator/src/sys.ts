import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { appendFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";

export interface ExecResult {
  /** Process exit code; 127 when the command is not found. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Extra variables on top of the current environment. */
  env?: Record<string, string>;
}

export interface SpawnOptions {
  cwd?: string;
  /** Called for every stdout line as it arrives. */
  onStdout(line: string): void;
  /** Called for every stderr line as it arrives. */
  onStderr(line: string): void;
}

export interface FileInfo {
  uid: number;
  mode: number;
  isDirectory: boolean;
}

/** Everything the checks touch on the machine, so tests can replace it. */
export interface Sys {
  exec(cmd: string, args: string[], opts?: ExecOptions): Promise<ExecResult>;
  /** Runs a long command, streaming its output line by line; resolves with the exit code (127 = not found). */
  spawn(cmd: string, args: string[], opts: SpawnOptions): Promise<number>;
  /** Runs a command attached to this terminal (stdin/stdout/stderr inherited); resolves with its exit code. */
  runInteractive(cmd: string, args: string[], opts: { cwd?: string }): Promise<number>;
  stat(path: string): Promise<FileInfo | null>;
  readFile(path: string): Promise<string | null>;
  /** Entry names in a directory, sorted; null when it can't be read. */
  readdir(path: string): Promise<string[] | null>;
  realpath(path: string): Promise<string | null>;
  /** True for anything at the path, including a broken symlink. */
  exists(path: string): Promise<boolean>;
  /** Creates the directory and any missing parents. */
  mkdir(path: string): Promise<void>;
  writeFile(path: string, content: string): Promise<void>;
  appendFile(path: string, content: string): Promise<void>;
  /** Moves a file; the target folder must exist. */
  rename(from: string, to: string): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
  /** Deletes a file or a whole directory; only for things mas itself just created. */
  remove(path: string): Promise<void>;
  /** Milliseconds since the epoch. */
  now(): number;
  uuid(): string;
  /** Whether a process with this id is running (for stale lock files). */
  isRunning(pid: number): boolean;
  pid: number;
  env: Record<string, string | undefined>;
  home: string;
  cwd: string;
  nodeVersion: string;
}

export const realSys: Sys = {
  exec(cmd, args, opts = {}) {
    return new Promise((resolve) => {
      const options = {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 15_000,
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        encoding: "utf8",
      } as const;
      execFile(cmd, args, options, (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr });
        const code =
          (err as NodeJS.ErrnoException).code === "ENOENT"
            ? 127
            : typeof err.code === "number"
              ? err.code
              : 1;
        resolve({ code, stdout, stderr });
      });
    });
  },
  spawn(cmd, args, opts) {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
      createInterface({ input: child.stdout }).on("line", opts.onStdout);
      createInterface({ input: child.stderr }).on("line", opts.onStderr);
      child.on("error", (e: NodeJS.ErrnoException) => resolve(e.code === "ENOENT" ? 127 : 1));
      child.on("close", (code) => resolve(code ?? 1));
    });
  },
  runInteractive(cmd, args, opts) {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd: opts.cwd, stdio: "inherit" });
      child.on("error", (e: NodeJS.ErrnoException) => resolve(e.code === "ENOENT" ? 127 : 1));
      child.on("close", (code) => resolve(code ?? 1));
    });
  },
  async stat(path) {
    try {
      const s = await stat(path);
      return { uid: s.uid, mode: s.mode & 0o7777, isDirectory: s.isDirectory() };
    } catch {
      return null;
    }
  },
  async readFile(path) {
    try {
      return await readFile(path, "utf8");
    } catch {
      return null;
    }
  },
  async readdir(path) {
    try {
      return (await readdir(path)).sort();
    } catch {
      return null;
    }
  },
  async realpath(path) {
    try {
      return await realpath(path);
    } catch {
      return null;
    }
  },
  async exists(path) {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  },
  async mkdir(path) {
    await mkdir(path, { recursive: true });
  },
  async writeFile(path, content) {
    await writeFile(path, content, "utf8");
  },
  async appendFile(path, content) {
    await appendFile(path, content, "utf8");
  },
  async rename(from, to) {
    await rename(from, to);
  },
  async symlink(target, path) {
    await symlink(target, path);
  },
  async remove(path) {
    await rm(path, { recursive: true, force: true });
  },
  now: () => Date.now(),
  uuid: () => randomUUID(),
  isRunning(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  pid: process.pid,
  env: process.env,
  home: homedir(),
  cwd: process.cwd(),
  nodeVersion: process.versions.node,
};
