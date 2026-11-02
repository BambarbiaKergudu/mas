import type { Io } from "./install.js";

// Interactive questions with defaults, shared by mas init and mas new.

/** Asks one question; null when input ended (Ctrl-D / Ctrl-C). */
export type Ask = (question: string) => Promise<string | null>;

export type Parsed<T> = { value: T } | { error: string };

export interface Question<T> {
  label: string;
  /** Shown in [brackets] and used for an empty answer. */
  fallback?: string;
  parse(answer: string): Parsed<T>;
}

/**
 * Returns `get(question)`: asks until the answer parses, or with `useDefaults` takes the default.
 * `get` returns null (after reporting) when the user cancels or there is no usable default.
 * `flag` is the command's take-the-defaults option, named in messages (e.g. --yes, --default).
 */
export function asker(io: Io, ask: Ask | undefined, useDefaults: boolean, command: string, flag: string) {
  return async function get<T>(q: Question<T>): Promise<T | null> {
    if (useDefaults || !ask) {
      const r: Parsed<T> = q.fallback === undefined ? { error: "nothing detected" } : q.parse(q.fallback);
      if ("value" in r) return r.value;
      io.err(`${command}: ${q.label}: ${r.error}. Run without ${flag} to enter it.`);
      return null;
    }
    for (;;) {
      const answer = await ask(`${q.label}${q.fallback === undefined ? "" : ` [${q.fallback}]`}: `);
      if (answer === null) {
        io.err(`\n${command}: cancelled, nothing written.`);
        return null;
      }
      const r = q.parse(answer.trim() || q.fallback || "");
      if ("value" in r) return r.value;
      io.out(`  ${r.error}`);
    }
  };
}

/** Comma-separated list; `-` means none when allowed. */
export function commaList(answer: string): string[] {
  return [...new Set(answer.split(",").map((s) => s.trim()).filter(Boolean))];
}
