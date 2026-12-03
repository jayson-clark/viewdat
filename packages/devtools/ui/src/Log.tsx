import { type ReactNode, useState } from "react";
import { VirtualList } from "./VirtualList.tsx";

export interface Row<T> {
  item: T;
  key: number;
  cells: ReactNode[];
  error?: boolean;
}

/** A virtualized table: a header, rows built only for what is in view, and the selected row's JSON below. */
export function Log<T>({
  items,
  keyOf,
  cells,
  isError,
  cols,
  header,
  detail,
  follow = true,
  toolbar,
}: {
  items: readonly T[];
  keyOf: (t: T) => number;
  cells: (t: T) => ReactNode[];
  isError?: (t: T) => boolean;
  cols: string;
  header: string[];
  detail: (t: T) => unknown;
  follow?: boolean;
  toolbar?: ReactNode;
}) {
  const [sel, setSel] = useState<number | null>(null);
  const selected = sel === null ? undefined : items.find((t) => keyOf(t) === sel);
  return (
    <div className="log">
      <div className="toolbar">
        {toolbar}
        <span className="muted">{items.length} shown</span>
      </div>
      <div className="grid head" style={{ gridTemplateColumns: cols }}>
        {header.map((h) => (
          <span key={h}>{h}</span>
        ))}
      </div>
      <div className="log-list">
        <VirtualList
          items={items}
          keyOf={keyOf}
          follow={follow}
          render={(t) => (
            <button
              type="button"
              className={`grid rowbtn${keyOf(t) === sel ? " sel" : ""}${isError?.(t) ? " err" : ""}`}
              style={{ gridTemplateColumns: cols }}
              onClick={() => setSel(keyOf(t))}
            >
              {cells(t).map((c, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed columns
                <span key={i}>{c}</span>
              ))}
            </button>
          )}
        />
      </div>
      {selected !== undefined && <pre className="detail">{json(detail(selected))}</pre>}
    </div>
  );
}

/** The args inside a sealed action's `sealed`, for display. A seal is tamper-proof, not encrypted (protocol §7.3.1). */
function unseal(v: unknown): unknown {
  const a = v as { sealed?: unknown };
  if (typeof a?.sealed !== "string") return v;
  try {
    const b64 = a.sealed.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const { sealed: _, ...rest } = a;
    return { ...rest, args: (JSON.parse(new TextDecoder().decode(bytes)) as { a: unknown }).a, sealed: true };
  } catch {
    return v;
  }
}

export const json = (v: unknown): string => JSON.stringify(v, (_, x) => unseal(x), 2) ?? "undefined";
export const clock = (t: number): string => new Date(t).toLocaleTimeString([], { hour12: false }) + `.${String(t % 1000).padStart(3, "0")}`;
