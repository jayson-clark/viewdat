declare const process: { env: { NODE_ENV?: string } };

/**
 * True in development builds only: reads the literal `process.env.NODE_ENV` that bundlers replace, in a form they
 * fold to a constant, so production bundles drop the development-only code behind it. Without a define and without a
 * global `process` (unbundled browser ESM) it is false, the safe choice for security defaults such as the localhost
 * entries of `allowUrls`.
 */
export const devBuild: boolean = (typeof process === "undefined" ? "production" : process.env.NODE_ENV) !== "production";
