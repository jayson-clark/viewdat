const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["style", "script", "textarea"]);
const TOKEN = /<!--[\s\S]*?-->|<(\/?)([A-Za-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|[^<]+|</gy;
const ATTR = /([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

function attrs(src: string): string {
  const list: [string, string | undefined][] = [];
  for (const m of src.matchAll(ATTR)) list.push([m[1]!, m[2] ?? m[3] ?? m[4]]);
  list.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return list.map(([k, v]) => (v === undefined ? ` ${k}` : ` ${k}="${v}"`)).join("");
}

/**
 * Normalizes server-rendered HTML for snapshots: one tag per line, indented by depth, attributes sorted, comments
 * (React's `<!-- -->` and suspense markers) dropped, and `useId` ids renamed in order of appearance (`id-1`, ...)
 * so they don't change with an unrelated component's hook.
 */
export function formatHtml(html: string): string {
  const lines: string[] = [];
  let depth = 0;
  const pad = () => "  ".repeat(depth);
  const re = new RegExp(TOKEN);
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const [tok, close, name, rest] = m;
    if (tok.startsWith("<!--")) continue;
    if (name === undefined) {
      const text = tok.replace(/\s+/g, " ").trim();
      if (text) lines.push(pad() + text);
      continue;
    }
    const tag = name.toLowerCase();
    if (close) {
      depth = Math.max(0, depth - 1);
      lines.push(`${pad()}</${tag}>`);
      continue;
    }
    const isVoid = VOID.has(tag);
    lines.push(`${pad()}<${tag}${attrs(rest!.replace(/\/\s*$/, ""))}${isVoid ? " /" : ""}>`);
    if (isVoid) continue;
    depth++;
    if (RAW.has(tag)) {
      // The body of a raw text element is kept as written.
      const end = html.indexOf(`</${tag}`, re.lastIndex);
      if (end >= 0) {
        const body = html.slice(re.lastIndex, end).trim();
        if (body) lines.push(pad() + body);
        re.lastIndex = end;
      }
    }
  }
  return renameIds(lines.join("\n"));
}

function renameIds(text: string): string {
  const seen = new Map<string, string>();
  return text.replace(/_R_[a-z0-9]+_|:R?[a-z0-9]+:/g, (id) => {
    let n = seen.get(id);
    if (n === undefined) seen.set(id, (n = `id-${seen.size + 1}`));
    return n;
  });
}
