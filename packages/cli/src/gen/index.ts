import type { CatalogJson } from "@viewdat/catalog";
import { generatePython } from "./python.js";
import { generateRust } from "./rust.js";

export interface GenOptions {
  /** Module/crate path the generated code imports the SDK from. Default: the SDK's package name. */
  sdk?: string;
}

/** A code generator: catalog.json in, one source file out (typed builders for that language's SDK). */
export type Generator = (catalog: CatalogJson, options: GenOptions) => string;

export const generators: Record<string, Generator> = {
  python: generatePython,
  rust: generateRust,
};
