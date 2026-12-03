import { useEffect, useMemo } from "react";
import type { Json } from "@viewdat/protocol";
import { metaTitle, useViewSelector } from "@viewdat/react/internal";
import { escapeJsonForScript } from "./document-script.js";

/** The attribute that marks the tags Viewdat manages in `<head>`. */
export const HEAD_ATTRIBUTE = "data-viewdat-head";

interface HeadTag {
  tag: "meta" | "link" | "script";
  attrs: Record<string, string>;
  /** Script text (JSON-LD). */
  text?: string;
}

interface Head {
  title?: string;
  tags: HeadTag[];
}

const isObject = (v: unknown): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";

function prefixed(map: unknown, prefix: string, attr: "property" | "name"): HeadTag[] {
  if (!isObject(map)) return [];
  const out: HeadTag[] = [];
  for (const [k, v] of Object.entries(map)) if (str(v)) out.push({ tag: "meta", attrs: { [attr]: k.startsWith(prefix) ? k : prefix + k, content: v } });
  return out;
}

/**
 * What a view's `meta.head` asks for: `{ title?, description?, canonical?, robots?, openGraph?: { [prop]: string },
 * twitter?: { [name]: string }, jsonLd?: object[], alternates?: { hreflang, href }[] }`. `meta.title` stands in for a
 * missing `head.title`. Anything of the wrong shape is skipped.
 */
function headOf(meta: Readonly<Record<string, Json>> | undefined): Head {
  const head: Head = { tags: [] };
  if (!meta) return head;
  const title = metaTitle(meta);
  if (title !== undefined) head.title = title;
  const h = meta.head;
  if (!isObject(h)) return head;
  const tags = head.tags;
  if (str(h.description)) tags.push({ tag: "meta", attrs: { name: "description", content: h.description } });
  if (str(h.robots)) tags.push({ tag: "meta", attrs: { name: "robots", content: h.robots } });
  if (str(h.canonical)) tags.push({ tag: "link", attrs: { rel: "canonical", href: h.canonical } });
  if (Array.isArray(h.alternates)) {
    for (const a of h.alternates)
      if (isObject(a) && str(a.hreflang) && str(a.href)) tags.push({ tag: "link", attrs: { rel: "alternate", hreflang: a.hreflang, href: a.href } });
  }
  tags.push(...prefixed(h.openGraph, "og:", "property"), ...prefixed(h.twitter, "twitter:", "name"));
  if (Array.isArray(h.jsonLd)) {
    for (const o of h.jsonLd) if (isObject(o)) tags.push({ tag: "script", attrs: { type: "application/ld+json" }, text: JSON.stringify(o) });
  }
  return head;
}

const escapeText = (s: string) => s.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
const escapeAttr = (s: string) => s.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The `<head>` markup for a view's `meta.head` (and `meta.title`), for server rendering: `<title>` and the
 * `<meta>`, `<link>` and JSON-LD `<script>` tags, the latter escaped like `documentScript`. The tags carry
 * `data-viewdat-head`, which the client's route view takes over and keeps current. Empty when `meta` asks for nothing.
 */
export function headTags(document: { meta?: Record<string, Json> | undefined }): string {
  const head = headOf(document.meta);
  let out = head.title === undefined ? "" : `<title>${escapeText(head.title)}</title>`;
  for (const t of head.tags) {
    const attrs = Object.entries(t.attrs)
      .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
      .join("");
    out += t.tag === "script" ? `<script${attrs} ${HEAD_ATTRIBUTE}>${escapeJsonForScript(t.text ?? "")}</script>` : `<${t.tag}${attrs} ${HEAD_ATTRIBUTE}>`;
  }
  return out;
}

function removeManaged(): void {
  for (const el of Array.from(document.head.querySelectorAll(`[${HEAD_ATTRIBUTE}]`))) el.remove();
}

function applyHead(head: Head): void {
  if (head.title !== undefined) document.title = head.title;
  removeManaged();
  for (const t of head.tags) {
    const el = document.createElement(t.tag);
    for (const [k, v] of Object.entries(t.attrs)) el.setAttribute(k, v);
    el.setAttribute(HEAD_ATTRIBUTE, "");
    if (t.text !== undefined) el.textContent = t.text;
    document.head.append(el);
  }
}

/**
 * Inside a route's view: keeps `document.title` and the managed head tags equal to the view's `meta`, on
 * navigation and on `meta` ops. The managed tags go away with the route.
 */
export function HeadManager(): null {
  const key = useViewSelector((store) => JSON.stringify(headOf(store.getMeta())));
  const head = useMemo(() => JSON.parse(key) as Head, [key]);
  useEffect(() => applyHead(head), [head]);
  useEffect(() => removeManaged, []);
  return null;
}
