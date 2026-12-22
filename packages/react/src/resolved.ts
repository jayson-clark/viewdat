import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { BoolOrRef, EnvKey, Json, Value } from "@viewdat/protocol";
import type { Env } from "@viewdat/client";
import { collectRefKeys, resolve, truthy, type EnvStore, type StateReader, type ViewStore } from "@viewdat/client/internal";
import type { Runtime } from "./runtime.js";

export interface Resolved {
  props: Record<string, Json>;
  visible: boolean;
}

interface ResolveCache {
  props: Record<string, Value> | undefined;
  visible: BoolOrRef | undefined;
  values: (Json | undefined)[];
  envValues: readonly unknown[];
  out: Resolved;
}

const NO_ENV_KEYS: readonly EnvKey[] = Object.freeze([]);
const NO_ENV: Env = Object.freeze({});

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

function resolveNode(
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

const noop = () => {};

/**
 * A node's `props` and `visible` with their references resolved. Subscribes to exactly the state keys and environment
 * keys they read, and stays the same object until one of those changes.
 */
export function useResolved(
  rt: Runtime,
  store: ViewStore,
  facts: EnvStore,
  props: Record<string, Value> | undefined,
  visible: BoolOrRef | undefined,
): Resolved {
  const { keys, envKeys } = useMemo(() => {
    const s = new Set<string>();
    const e = new Set<EnvKey>();
    collectRefKeys(props, s, e);
    collectRefKeys(visible, s, e);
    return { keys: [...s], envKeys: e.size ? [...e] : NO_ENV_KEYS };
  }, [props, visible]);
  const subscribe = useCallback(
    (cb: () => void) => {
      if (keys.length === 0 && envKeys.length === 0) return noop;
      const gated = rt.animator ? rt.animator.gate(store, cb) : cb;
      const offs = [...keys.map((k) => store.subscribeState(k, gated)), ...envKeys.map((k) => facts.subscribe(gated, k))];
      return () => {
        for (const off of offs) off();
      };
    },
    [store, keys, envKeys, rt, facts],
  );
  const cache = useRef<ResolveCache | null>(null);
  const read = (readEnv: () => Env) => () => resolveNode(cache, props, visible, keys, store.readState, envKeys, readEnv, store.getBreakpoints());
  // Server rendering and hydration read `$env` from the provider's `initialEnv`; the device's facts apply after.
  return useSyncExternalStore(
    subscribe,
    read(() => store.getEnv()),
    read(() => rt.initialEnv ?? NO_ENV),
  );
}
