import type { BoolOrRef, EnvKey, Json, Value } from "@viewdat/protocol";
import type { Env } from "@viewdat/client";
import { resolve, truthy, type StateReader } from "@viewdat/client/internal";

export interface Resolved {
  props: Record<string, Json>;
  visible: boolean;
}

export interface ResolveCache {
  props: Record<string, Value> | undefined;
  visible: BoolOrRef | undefined;
  values: (Json | undefined)[];
  envValues: readonly unknown[];
  out: Resolved;
}

export const NO_ENV_KEYS: readonly EnvKey[] = Object.freeze([]);
export const NO_ENV: Env = Object.freeze({});

const NO_PROPS: Record<string, Json> = Object.freeze({}) as Record<string, Json>;

/** A prop that resolves to null is absent (protocol §3): components never receive null props. */
function withoutNulls(props: Record<string, Json>): Record<string, Json> {
  for (const k in props) {
    if (props[k] === null) {
      const out: Record<string, Json> = {};
      for (const k2 in props) if (props[k2] !== null) out[k2] = props[k2]!;
      return out;
    }
  }
  return props;
}

export function resolveNode(
  cache: { current: ResolveCache | null },
  props: Record<string, Value> | undefined,
  visible: BoolOrRef | undefined,
  keys: readonly string[],
  read: StateReader,
  envKeys: readonly EnvKey[],
  readEnv: () => Env,
  breakpoints: readonly string[],
): Resolved {
  const prev = cache.current;
  const env = envKeys.length === 0 ? NO_ENV : readEnv();
  if (prev && prev.props === props && prev.visible === visible) {
    let same = true;
    for (let i = 0; i < keys.length; i++) {
      if (read(keys[i]!) !== prev.values[i]) {
        same = false;
        break;
      }
    }
    for (let i = 0; same && i < envKeys.length; i++) if (env[envKeys[i]!] !== prev.envValues[i]) same = false;
    if (same) return prev.out;
  }
  const values = keys.map(read);
  const out: Resolved = {
    props: props ? withoutNulls(resolve(props, read, env, breakpoints) as Record<string, Json>) : NO_PROPS,
    // `visible` hides on any falsy value, so an unset key hides (§4.1 truthiness).
    visible: visible === undefined || visible === true ? true : visible === false ? false : truthy(resolve(visible, read, env, breakpoints)),
  };
  cache.current = { props, visible, values, envValues: envKeys.length === 0 ? NO_ENV_KEYS : envKeys.map((k) => env[k]), out };
  return out;
}
