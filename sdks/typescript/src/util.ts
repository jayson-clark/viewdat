import type { ZodError } from "zod";

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function hasKeys(o: object): boolean {
  for (const _ in o) return true;
  return false;
}

/** What failed a schema, for an error message: `items.0.qty: expected number; (root): ...`. */
export const issuesText = (error: ZodError): string => error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");

/** Runs at most `n` of the queued tasks at once. */
export function limiter(n: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => waiting.push(r));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next)
        next(); // the slot passes to the next task
      else active--;
    }
  };
}
