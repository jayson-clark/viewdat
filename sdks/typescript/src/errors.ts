import type { OpList } from "./types.js";

/**
 * An error with a protocol error code, rendered as
 * `{ error: { code, message }, ops? }` (http.md §6). Throw it from a handler,
 * the `auth` hook, or a section to choose the status and recovery ops:
 *
 *   throw new ViewdatError("cart.not_found", { status: 404, ops: [refresh()] });
 */
export class ViewdatError extends Error {
  readonly code: string;
  readonly status: number;
  readonly ops?: OpList;
  /** Extra response headers, e.g. `Retry-After`. */
  readonly headers?: Record<string, string>;

  constructor(code: string, opts: { status?: number; message?: string; ops?: OpList; headers?: Record<string, string>; cause?: unknown } = {}) {
    super(opts.message ?? code, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "ViewdatError";
    this.code = code;
    this.status = opts.status ?? 500;
    if (opts.ops) this.ops = opts.ops;
    if (opts.headers) this.headers = opts.headers;
  }
}

/** An error a platform answered an event with (sections §8.3): its code and message are quoted in the log. @internal */
export class PlatformError extends ViewdatError {}

/** Where the SDK writes its log lines; `console` fits. */
export interface Logger {
  /** Informational lines (the resolved mode at startup). Optional: loggers without it skip them. */
  info?(message: string): void;
  /** Problems that don't fail a request (development warnings, stripped output). */
  warn(message: string): void;
  /** Failures, with the error that caused them when there is one. */
  error(message: string, error?: unknown): void;
}

/** The default logger: every line goes to stderr with a `[viewdat]` prefix. */
export const consoleLogger: Logger = {
  // stderr, like warn/error: a library's own log lines must never mix into a program's stdout
  // (e.g. `viewdat sections export > sections.json`).
  info: (m) => console.error(`[viewdat] ${m}`),
  warn: (m) => console.warn(`[viewdat] ${m}`),
  error: (m, e) => (e === undefined ? console.error(`[viewdat] ${m}`) : console.error(`[viewdat] ${m}`, e)),
};
