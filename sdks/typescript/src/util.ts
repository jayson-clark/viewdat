import type { ZodError } from "zod";

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function hasKeys(o: object): boolean {
  for (const _ in o) return true;
  return false;
}

/** What failed a schema, for an error message: `items.0.qty: expected number; (root): ...`. */
export const issuesText = (error: ZodError): string => error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");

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
