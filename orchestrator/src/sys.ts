import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";

export interface ExecResult {
  /** Process exit code; 127 when the command is not found. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface FileInfo {
  uid: number;
  mode: number;
  isDirectory: boolean;
}

/** Everything the checks touch on the machine, so tests can replace it. */
export interface Sys {
  exec(cmd: string, args: string[]): Promise<ExecResult>;
  stat(path: string): Promise<FileInfo | null>;
  readFile(path: string): Promise<string | null>;
  realpath(path: string): Promise<string | null>;
  env: Record<string, string | undefined>;
  home: string;
  nodeVersion: string;
}

export const realSys: Sys = {
  exec(cmd, args) {
    return new Promise((resolve) => {
      execFile(cmd, args, { timeout: 15_000, encoding: "utf8" }, (err, stdout, stderr) => {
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
  async realpath(path) {
    try {
      return await realpath(path);
    } catch {
      return null;
    }
  },
  env: process.env,
  home: homedir(),
  nodeVersion: process.versions.node,
};
