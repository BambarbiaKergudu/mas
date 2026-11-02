import { YAMLParseError, parse } from "yaml";

// Strict validation shared by config.yaml and project.yaml.

/** A settings file that can't be used; lists every problem found. */
export class ConfigError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`${file} is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

/** Parses YAML text; syntax errors become a ConfigError naming the line. */
export function parseYaml(text: string, file: string): unknown {
  try {
    return parse(text);
  } catch (e) {
    const where = e instanceof YAMLParseError && e.linePos ? `line ${e.linePos[0].line}: ` : "";
    const msg = (e as Error).message.split("\n")[0] ?? "";
    throw new ConfigError(file, [`${where}${msg}`]);
  }
}

export type Obj = Record<string, unknown>;

export function isMapping(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Collects problems with their YAML path; readers return a placeholder so checking continues.
 * Once a path has failed, problems inside it are follow-ups and are not reported again.
 */
export class Validator {
  problems: string[] = [];
  private failed = new Set<string>();

  fail(path: string, msg: string, at = path): void {
    for (let p = at; p; p = parent(p)) if (this.failed.has(p)) return;
    this.failed.add(at);
    this.problems.push(path ? `${path}: ${msg}` : msg);
  }

  /** A mapping with exactly `required` keys plus any of `optional`. */
  obj(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Obj {
    if (!isMapping(value)) {
      this.fail(path, `expected a mapping, got ${describe(value)}`);
      return {};
    }
    const o = value;
    for (const k of required) if (!(k in o)) this.fail(path, `missing '${k}'`, join2(path, k));
    for (const k of Object.keys(o)) {
      if (!required.includes(k) && !optional.includes(k)) this.fail(join2(path, k), "unknown key");
    }
    return o;
  }

  /** A mapping with any keys (names chosen by the user). */
  map(value: unknown, path: string): Obj {
    return this.obj(value, path, [], isMapping(value) ? Object.keys(value) : []);
  }

  str(value: unknown, path: string): string {
    if (typeof value === "string" && value.trim()) return value;
    this.fail(path, `expected a non-empty string, got ${describe(value)}`);
    return "";
  }

  oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
    if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
    this.fail(path, `expected one of ${allowed.join(", ")}, got ${describe(value)}`);
    return allowed[0] as T;
  }

  bool(value: unknown, path: string, fallback = false): boolean {
    if (value === undefined) return fallback;
    if (typeof value === "boolean") return value;
    this.fail(path, `expected true or false, got ${describe(value)}`);
    return fallback;
  }

  num(value: unknown, path: string, check: (n: number) => boolean, what: string): number {
    if (typeof value === "number" && Number.isFinite(value) && check(value)) return value;
    this.fail(path, `expected ${what}, got ${describe(value)}`);
    return 0;
  }

  list<T>(value: unknown, path: string, item: (v: unknown, path: string) => T): T[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      this.fail(path, `expected a list, got ${describe(value)}`);
      return [];
    }
    const items = value.map((v, i) => item(v, `${path}[${i}]`));
    const seen = new Set<unknown>();
    value.forEach((v, i) => {
      if (seen.has(v)) this.fail(`${path}[${i}]`, `duplicate ${describe(v)}`);
      seen.add(v);
    });
    return items;
  }

  /** A mapping keyed by exactly the names in `keys`. */
  record<K extends string, T>(value: unknown, path: string, keys: readonly K[], item: (v: unknown, path: string) => T) {
    const o = this.obj(value, path, keys);
    return Object.fromEntries(keys.map((k) => [k, item(o[k], join2(path, k))])) as Record<K, T>;
  }
}

/** "a.b[2]" → "a.b", "a.b" → "a", "a" → "". */
function parent(path: string): string {
  return path.replace(/(\.[^.[]+|\[\d+\])$|^[^.[]+$/, "");
}

export function join2(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

export function describe(v: unknown): string {
  if (v === undefined) return "nothing";
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (typeof v === "object") return "a mapping";
  return JSON.stringify(v);
}

