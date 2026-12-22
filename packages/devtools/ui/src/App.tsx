import { useEffect, useMemo, useReducer, useState } from "react";
import type { Node } from "@viewdat/protocol";
import type { UiMessage } from "../../src/protocol.ts";
import { Log, clock, json } from "./Log.tsx";
import { type AppState, emptyStore, reduceAll } from "./store.ts";

const TABS = ["Views", "State", "Ops", "Channels", "Network", "Diagnostics"] as const;
type Tab = (typeof TABS)[number];

/** The server's messages, batched into one render per 50 ms (a timer, not rAF, so a background tab keeps up). */
function useDevtoolsStore() {
  const [store, apply] = useReducer((s: typeof emptyStore, ms: UiMessage[]) => reduceAll(s, ms), emptyStore);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    let ws: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let queue: UiMessage[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const flush = () => {
      flushTimer = undefined;
      const ms = queue;
      queue = [];
      apply(ms);
    };
    const connect = () => {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ui`);
      ws.onopen = () => setConnected(true);
      ws.onmessage = (e) => {
        queue.push(JSON.parse(e.data));
        flushTimer ??= setTimeout(flush, 50);
      };
      ws.onclose = () => {
        setConnected(false);
        if (!closed) retry = setTimeout(connect, 1000);
      };
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      clearTimeout(flushTimer);
      ws?.close();
    };
  }, []);
  return { store, connected };
}

export function App() {
  const { store, connected } = useDevtoolsStore();
  const apps = Object.values(store.apps);
  const [picked, setPicked] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>("Views");
  const app: AppState | undefined = (picked !== null ? store.apps[picked] : undefined) ?? apps.findLast((a) => a.online) ?? apps.at(-1);
  return (
    <div className="app">
      <header>
        <strong>Viewdat devtools</strong>
        <select value={app?.info.id ?? ""} onChange={(e) => setPicked(Number(e.target.value))} aria-label="Connected app">
          {apps.length === 0 && <option value="">no apps connected</option>}
          {apps.map((a) => (
            <option key={a.info.id} value={a.info.id}>
              {a.info.app} ({a.info.platform}){a.online ? "" : " - offline"}
            </option>
          ))}
        </select>
        <span className={`dot ${connected ? "on" : ""}`} title={connected ? "connected to the devtools server" : "reconnecting to the devtools server"} />
        <nav>
          {TABS.map((t) => (
            <button type="button" key={t} className={t === tab ? "active" : ""} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </nav>
      </header>
      <main>{app ? <Panels app={app} tab={tab} /> : <p className="empty">Waiting for an app. Call connectDevtools(client) in a development build.</p>}</main>
    </div>
  );
}

function Panels({ app, tab }: { app: AppState; tab: Tab }) {
  const [viewId, setViewId] = useState<number | null>(null);
  const view = app.views.find((s) => s.viewId === viewId) ?? app.views.at(-1);
  switch (tab) {
    case "Views":
      return <ViewsPanel app={app} viewId={view?.viewId} pick={setViewId} />;
    case "State":
      return <StatePanel app={app} viewId={view?.viewId} pick={setViewId} />;
    case "Ops":
      return <OpsPanel app={app} />;
    case "Channels":
      return <ChannelsPanel app={app} />;
    case "Network":
      return <NetworkPanel app={app} />;
    case "Diagnostics":
      return <DiagnosticsPanel app={app} />;
  }
}

function ViewList({ app, viewId, pick }: { app: AppState; viewId: number | undefined; pick: (id: number) => void }) {
  return (
    <ul className="views" aria-label="Views">
      {app.views.length === 0 && <li className="empty">no views</li>}
      {app.views.map((s) => (
        <li key={s.viewId}>
          <button type="button" className={s.viewId === viewId ? "sel" : ""} onClick={() => pick(s.viewId)}>
            <span>{s.path}</span>
            <small>
              #{s.viewId} {s.status}
            </small>
          </button>
        </li>
      ))}
    </ul>
  );
}

// ── Tree ────────────────────────────────────────────────────────────────────

/** Where a node sits: `c<i>` child, `s<slot>:<i>` slot entry, `f` fallback, joined by "/". */
function resolve(root: Node, key: string): Node | undefined {
  let n: Node | undefined = root;
  for (const step of key ? key.split("/") : []) {
    if (!n) return undefined;
    if (step === "f") n = n.fallback;
    else if (step[0] === "c") n = n.children?.[Number(step.slice(1))];
    else {
      const [slot, i] = step.slice(1).split(":") as [string, string];
      n = n.slots?.[slot]?.[Number(i)];
    }
  }
  return n;
}

function* kids(n: Node): Generator<[string, Node, string?]> {
  for (const [i, c] of (n.children ?? []).entries()) yield [`c${i}`, c];
  for (const [slot, list] of Object.entries(n.slots ?? {})) for (const [i, c] of list.entries()) yield [`s${slot}:${i}`, c, slot];
  if (n.fallback) yield ["f", n.fallback, "fallback"];
}

function TreeNode({
  node,
  id,
  depth,
  flipped,
  selected,
  flip,
  select,
  slot,
}: {
  node: Node;
  id: string;
  depth: number;
  flipped: Set<string>;
  selected: string | null;
  flip: (id: string) => void;
  select: (id: string) => void;
  slot?: string;
}) {
  const children = [...kids(node)];
  const open = depth < 2 !== flipped.has(id);
  return (
    <li>
      <div className={`tnode${selected === id ? " sel" : ""}`}>
        {children.length ? (
          <button type="button" className="twisty" aria-label={open ? "collapse" : "expand"} aria-expanded={open} onClick={() => flip(id)}>
            {open ? "▾" : "▸"}
          </button>
        ) : (
          <span className="twisty" />
        )}
        <button type="button" className="tlabel" onClick={() => select(id)}>
          {slot && <small>{slot}: </small>}
          <b>{node.type}</b>
          {node.id && <span className="muted"> #{node.id}</span>}
          {node.visible !== undefined && <span className="muted"> (visible)</span>}
        </button>
      </div>
      {open && children.length > 0 && (
        <ul>
          {children.map(([key, child, s]) => (
            <TreeNode
              key={key}
              node={child}
              id={id ? `${id}/${key}` : key}
              depth={depth + 1}
              flipped={flipped}
              selected={selected}
              flip={flip}
              select={select}
              slot={s}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function ViewsPanel({ app, viewId, pick }: { app: AppState; viewId: number | undefined; pick: (id: number) => void }) {
  const view = app.views.find((s) => s.viewId === viewId);
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const root = view?.document?.root;
  const node = root && selected !== null ? resolve(root, selected) : undefined;
  const flip = (id: string) =>
    setFlipped((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  return (
    <div className="cols">
      <ViewList app={app} viewId={viewId} pick={pick} />
      <div className="tree">
        {root ? (
          <ul>
            <TreeNode node={root} id="" depth={0} flipped={flipped} selected={selected} flip={flip} select={setSelected} />
          </ul>
        ) : (
          <p className="empty">No document.</p>
        )}
      </div>
      <pre className="detail side">
        {node ? json({ type: node.type, id: node.id, props: node.props, on: node.on, visible: node.visible }) : "Select a node."}
      </pre>
    </div>
  );
}

function StatePanel({ app, viewId, pick }: { app: AppState; viewId: number | undefined; pick: (id: number) => void }) {
  const state = app.views.find((s) => s.viewId === viewId)?.state ?? {};
  const keys = useMemo(() => Object.keys(state).sort(), [state]);
  return (
    <div className="cols">
      <ViewList app={app} viewId={viewId} pick={pick} />
      <table className="state">
        <tbody>
          {keys.length === 0 && (
            <tr>
              <td className="empty">no state</td>
            </tr>
          )}
          {keys.map((k) => (
            <tr key={k}>
              <th>{k}</th>
              <td>
                <code>{JSON.stringify(state[k])}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── Logs ────────────────────────────────────────────────────────────────────

const SOURCES = ["event", "channel", "local", "stream", "optimistic"];

function OpsPanel({ app }: { app: AppState }) {
  const [source, setSource] = useState("");
  const [failed, setFailed] = useState(false);
  const items = useMemo(() => app.ops.filter((o) => (!source || o.e.source === source) && (!failed || !o.e.ok)), [app.ops, source, failed]);
  return (
    <Log
      items={items}
      keyOf={(o) => o.seq}
      cols="100px 70px 150px 1fr 60px"
      header={["time", "source", "path", "ops", "result"]}
      isError={(o) => !o.e.ok}
      cells={(o) => [
        clock(o.t),
        o.e.source,
        o.e.path,
        o.truncated ? `(truncated, ${Math.round(o.truncated / 1024)} KB)` : o.e.ops.map((op) => op.op).join(", "),
        o.e.ok ? "ok" : (o.e.error?.code ?? "error"),
      ]}
      detail={(o) => o.e}
      toolbar={
        <>
          <select value={source} onChange={(e) => setSource(e.target.value)} aria-label="Filter by source">
            <option value="">all sources</option>
            {SOURCES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <label>
            <input type="checkbox" checked={failed} onChange={(e) => setFailed(e.target.checked)} /> failed only
          </label>
        </>
      }
    />
  );
}

function ChannelsPanel({ app }: { app: AppState }) {
  const status = app.channelStatus;
  return (
    <div className="stack">
      <div className="summary">
        <span>
          state: <b>{status?.state ?? "unknown"}</b>
        </span>
        {Object.entries(app.channels).map(([name, c]) => (
          <span key={name} className="chip">
            {name} seq {c.seq ?? "-"} ({c.count})
          </span>
        ))}
      </div>
      <Log
        items={app.channelLog}
        keyOf={(c) => c.seq}
        cols="100px 200px 60px 1fr"
        header={["time", "channel", "seq", "ops"]}
        isError={(c) => !!c.e.error}
        cells={(c) => [clock(c.t), c.e.channel, c.e.seq ?? "", c.e.error ? c.e.error.code : (c.e.ops ?? []).map((op) => op.op).join(", ")]}
        detail={(c) => c.e}
      />
    </div>
  );
}

function NetworkPanel({ app }: { app: AppState }) {
  return (
    <Log
      items={app.requests}
      keyOf={(r) => r.seq}
      cols="100px 56px 1fr 60px 70px 80px"
      header={["time", "method", "url", "status", "ms", "bytes"]}
      isError={(r) => !!r.e.error || (r.e.status ?? 0) >= 400}
      cells={(r) => [clock(r.t), r.e.method, r.e.url, r.e.error ?? r.e.status ?? "...", r.e.ms === undefined ? "" : Math.round(r.e.ms), r.e.bytes ?? ""]}
      detail={(r) => r.e}
    />
  );
}

function DiagnosticsPanel({ app }: { app: AppState }) {
  return (
    <Log
      items={app.diagnostics}
      keyOf={(d) => d.seq}
      cols="100px 200px 150px 1fr"
      header={["time", "code", "path", "message"]}
      cells={(d) => [clock(d.t), d.e.code, d.e.path ?? "", d.e.message]}
      detail={(d) => d.e}
    />
  );
}
