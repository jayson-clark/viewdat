import type { ZodError } from "zod";

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function hasKeys(o: object): boolean {
  for (const _ in o) return true;
  return false;
}

/** `s`, cut off after `max` characters (never between the halves of one). */
export function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, /[\ud800-\udbff]/.test(s[max - 1]!) ? max - 1 : max)}…`;
}

/** A string from a client in a log line: quoted, on one line, and cut, so it can't pass for another entry or fill the log. */
export const quoted = (s: string): string =>
  JSON.stringify(cut(s, 200)).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** The most an error message says about what failed a schema: a small request can have an issue per item it sends. */
const MAX_ISSUES = 20;
const MAX_ISSUES_CHARS = 4096;

/** What failed a schema, for an error message: `items.0.qty: expected number; (root): ...; and 3 more`. */
export function issuesText({ issues }: ZodError): string {
  const listed = issues.slice(0, MAX_ISSUES).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
  const text = cut(listed.join("; "), MAX_ISSUES_CHARS);
  return issues.length > MAX_ISSUES ? `${text}; and ${issues.length - MAX_ISSUES} more` : text;
}

/** A duration from the app's options as a timer takes it: past about 24.8 days (or Infinity) a timer would fire at once. */
export const timerMs = (ms: number): number => Math.min(ms, 2 ** 31 - 1);

/** `promise`, or a rejection with `late()` when it hasn't settled after `ms`. */
export function within<T>(promise: Promise<T>, ms: number, late: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(late()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Runs at most `n` of the queued tasks at once, first come, first served. */
export function limiter(n: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  let waiting: (() => void)[] = [];
  let head = 0; // the first still waiting: shifting a long list copies it
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting[head];
      if (next) {
        if (++head === waiting.length) {
          waiting = [];
          head = 0;
        }
        next(); // the slot passes to the next task
      } else active--;
    }
  };
}
