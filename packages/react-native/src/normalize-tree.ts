import { isObj } from "@viewdat/client/internal";

/** A node of a rendered tree, with the props made serializable. */
export interface NativeNode {
  type: string;
  props?: Record<string, unknown>;
  children?: (NativeNode | string)[];
}

/** A rendered host tree (`null`: nothing rendered). */
export type NativeTree = NativeNode | (NativeNode | string)[] | null;

function cleanValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(cleanValue);
  if (!isObj(v)) return v;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(v).sort()) if (typeof v[key] !== "function" && v[key] !== undefined) out[key] = cleanValue(v[key]);
  return out;
}

/** Makes a rendered tree snapshot-stable: function props (handlers, refs) are dropped, `undefined` props too, keys are sorted. */
export function normalizeTree(tree: unknown): NativeTree {
  if (Array.isArray(tree)) return tree.map((t) => (typeof t === "string" ? t : (normalizeTree(t) as NativeNode)));
  if (!isObj(tree)) return null;
  const node: NativeNode = { type: String(tree.type) };
  const props = cleanValue(tree.props);
  if (isObj(props) && Object.keys(props).length) node.props = props;
  if (Array.isArray(tree.children)) node.children = tree.children.map((c) => (typeof c === "string" ? c : (normalizeTree(c) as NativeNode)));
  return node;
}
