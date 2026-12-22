import {
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import type { ThemeValues } from "@viewdat/catalog";
import {
  a11yProps,
  createRegistry,
  staticBehavior,
  useAppear,
  useBreakpoints,
  useEnv,
  useHydratedInput,
  type RegistryImpls,
  type ViewdatRegistry,
} from "@viewdat/react-dom";
import type { Std } from "./catalog.js";
import { stdRuntime } from "./runtime.js";
import {
  ParentContext,
  BASE,
  at,
  anyAbove,
  isLayered,
  keepHeight,
  gradientOf,
  keepRatio,
  levelAt,
  levelsOf,
  type FlexParent,
  type Level,
  paddingStyle,
  radiusOf,
  radiusStyle,
  sizeStyle,
  spacing,
  stackStyle,
  surfaceOf,
  textStyleOf,
  toneOf,
  type Style,
  useLook,
  withFont,
  withScheme,
} from "./layout.js";
import { parseDate } from "./date.js";
import { useEmbedAllowed } from "./embed.js";
import { focalPosition, pickSource, placeholderColor, placeholderImage } from "./media.js";
import { NestedView, ThemeContext, useActionHref, useSchemeTheme } from "@viewdat/react/internal";
import { isBreakpointMap } from "@viewdat/catalog/runtime";
import { useLinkDispatch } from "./link.js";
import { HEADING_STYLES, blockAlign, hasMark, headingLevel, listStart, runLook } from "./rich.js";
import type { Block, Inline, Media, Video as VideoValue } from "./schema.js";
import type { StdOptions } from "./types.js";

type Props = Record<string, any>;

// ── Responsive styles ──
// A node with no breakpoint map gets an inline style. One with a map gets a class and a media-query stylesheet
// (a React `<style href precedence>`, emitted once per distinct stylesheet, in server output too), so the first
// paint is right without JavaScript and hydration sees the same markup.

const UNITLESS = new Set(["aspectRatio", "flexGrow", "flexShrink", "fontWeight", "lineHeight", "opacity", "order", "zIndex"]);
/** Characters that could end the declaration. Production doesn't validate props, and some come from stored content. */
const UNSAFE = /[;{}<\\]|\/\*/;
/** An inline style without values that could end their declaration: React writes them into server output as they are. */
function inline(style: Style): CSSProperties {
  const out: Style = {};
  for (const [k, v] of Object.entries(style)) if (!UNSAFE.test(String(v))) out[k] = v;
  return out as CSSProperties;
}
const declaration = (key: string, value: string | number) => {
  if (UNSAFE.test(String(value))) return "";
  return `${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${typeof value === "number" && value !== 0 && !UNITLESS.has(key) ? `${value}px` : value}`;
};

function stylesheet(styleAt: (level: Level) => Style, levels: number[], order: readonly string[], widths: Readonly<Record<string, number>>): string {
  let prev = styleAt(BASE);
  let css = `&{${Object.entries(prev)
    .map(([k, v]) => declaration(k, v))
    .join(";")}}`;
  for (const level of levels) {
    // A level whose breakpoint has no configured width is never reached.
    const width = widths[order[level - 1]!];
    if (width === undefined) continue;
    const next = styleAt(levelAt(order, level));
    const changes: string[] = [];
    for (const [k, v] of Object.entries(next)) if (prev[k] !== v) changes.push(declaration(k, v));
    for (const k of Object.keys(prev)) if (!(k in next)) changes.push(declaration(k, "unset"));
    if (changes.length) css += `@media(min-width:${width}px){&{${changes.join(";")}}}`;
    prev = next;
  }
  return css;
}

/** FNV-1a, base 36: the same text gives the same class on the server and in the browser. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

interface Box {
  className?: string;
  style: CSSProperties | undefined;
  /** Render next to the element. */
  sheet: ReactNode;
}

/**
 * The layout of a node: `styleAt(level)` for its props, applied inline or as media queries (at the renderer's
 * breakpoint widths, in the catalog's order) when a prop or the parent's direction, gap or alignment is a breakpoint map. Without
 * configured widths, the `base` values apply.
 */
function useBox(p: Props, parent: FlexParent | null, styleAt: (level: Level) => Style, select?: string): Box {
  const table = useBreakpoints();
  return useMemo(() => {
    const levels = table ? levelsOf(p, parent, table.order) : [];
    // A style for other elements than the node's own (`select`) is always a stylesheet.
    if ((!levels.length || !table) && select === undefined) return { style: inline(styleAt(BASE)), sheet: null };
    const css = stylesheet(styleAt, table ? levels : [], table?.order ?? [], table?.byName ?? {});
    const name = `viewdat-std-${hash(css + (select ?? ""))}`;
    return {
      className: name,
      style: undefined,
      sheet: (
        <style href={`viewdat-std-${name}`} precedence="viewdat">
          {css.replaceAll("&", `.${name}${select ?? ""}`)}
        </style>
      ),
    };
  }, [p, table, parent, styleAt, select]);
}

/** What a container tells its children (one object while it doesn't change, so they don't re-render). */
const useFlexParent = (direction: FlexParent["direction"], { gap, gapX, gapY, align }: Props): FlexParent =>
  useMemo(() => ({ direction, gap, gapX, gapY, align }), [direction, gap, gapX, gapY, align]);

/** A container with layers behind its content, or over its first child. */
const BEHIND: Style = { position: "relative", isolation: "isolate" };

/** The class of what a Stack draws itself behind its content (a background image, a press target), which isn't a child. */
const BEHIND_CLASS = "viewdat-std-behind";
/**
 * The children of a layered Stack after its first: not its own layers, and not the stylesheets React may put among
 * the children in server output.
 */
const NOT_CONTENT = `.${BEHIND_CLASS},style,link,script,template`;
const LATER_LAYERS = `>:not(${NOT_CONTENT})~:not(${NOT_CONTENT})`;
/** Important: a child's own inline position (a Stack with layers of its own is `relative`) mustn't keep it in the flow. */
const LAYER_OVER: Style = { position: "absolute !important", inset: "0 !important" };

const flexBox: Style = { boxSizing: "border-box" };

// ── Type ──

/** A text style and tone as CSS; with `own`, the node's own font props over the style, at that level. */
function typography(theme: ThemeValues, name: string | undefined, tone?: unknown, own?: { props: Props; level: Level }): CSSProperties {
  const t = own ? withFont(textStyleOf(theme, name), own.props, own.level) : textStyleOf(theme, name);
  return {
    margin: 0,
    fontSize: t.size,
    lineHeight: `${t.lineHeight}px`,
    fontWeight: t.weight,
    ...(t.family && { fontFamily: t.family }),
    ...(t.letterSpacing !== undefined && { letterSpacing: t.letterSpacing }),
    color: toneOf(theme, tone).color,
  };
}

const withoutColor = ({ color: _, ...rest }: CSSProperties): CSSProperties => rest;

// ── Links ──

/** A real link: plain clicks run the action, and new-tab and new-window gestures are left to the browser. */
const linkProps = (href: string, press: () => unknown) => ({
  href,
  onClick: (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (press() !== false) e.preventDefault();
  },
});

// A Stack with a `press` action has a link (or button) under its content, not around it: links and buttons can't be
// nested. The content lets clicks through to it, except where it is interactive itself.
const PRESS_CSS =
  ".viewdat-std-press{position:relative;isolation:isolate}" +
  ".viewdat-std-press-target{position:absolute;inset:0;z-index:-1;margin:0;padding:0;border:0;background:none;cursor:pointer;outline:none}" +
  ".viewdat-std-press:has(>.viewdat-std-press-target:focus-visible){outline:auto}" +
  ".viewdat-std-press>:not(.viewdat-std-press-target){pointer-events:none}" +
  ".viewdat-std-press :is(a,button,input,select,textarea,label,summary,audio,video,iframe,[tabindex],[contenteditable]){pointer-events:auto}";

function PressTarget({ props, press, href, labelledBy }: { props: Props; press: () => void; href: string | undefined; labelledBy: string }) {
  const attrs = {
    className: `viewdat-std-press-target ${BEHIND_CLASS}`,
    // Named by its label, else by the content.
    "aria-labelledby": props.a11yLabel === undefined ? labelledBy : undefined,
    tabIndex: props.a11yHidden ? -1 : undefined,
    ...a11yProps({ a11yLabel: props.a11yLabel, a11yHint: props.a11yHint }),
  };
  return (
    <>
      <style href="viewdat-std-press" precedence="viewdat">
        {PRESS_CSS}
      </style>
      {href ? <a {...attrs} {...linkProps(href, press)} /> : <button type="button" {...attrs} onClick={press} />}
    </>
  );
}

// ── Layout ──

interface PressEvents {
  press?: (() => void) | undefined;
  appear?: (() => void) | undefined;
}
interface PressLinks {
  press?: string;
}

function Stack({ props, children, events, links }: { props: Props; children: ReactNode; events: PressEvents; links?: PressLinks }) {
  // The container's own colors are in its scheme too.
  const merged = useSchemeTheme(props.colorScheme);
  const around = useLook();
  const theme = merged ? withScheme(merged.theme, merged.scheme) : around;
  const parent = useContext(ParentContext);
  const ref = useRef<HTMLDivElement>(null);
  useAppear(ref, events.appear);
  const id = useId();
  const press = events.press;
  const self = useFlexParent(props.direction ?? "column", props);
  const layered = isLayered(props);
  const box = useBox(props, parent, (l) => ({
    ...flexBox,
    ...(props.colorScheme && merged && { colorScheme: merged.scheme }),
    ...((props.backgroundImage || layered) && BEHIND),
    ...stackStyle(props, theme, l, around),
    ...(at(props.clip, l) && keepHeight(parent, l)),
    ...sizeStyle(props, parent, theme, l),
  }));
  // Over the first child, at the levels where the children are layers.
  const layers = useBox(props, null, (l) => (layered && at(props.direction, l) === "layers" ? LAYER_OVER : {}), LATER_LAYERS);
  const classes = [press && "viewdat-std-press", box.className, layered && layers.className].filter(Boolean).join(" ") || undefined;
  return (
    <>
      {box.sheet}
      {layered && layers.sheet}
      <div
        ref={ref}
        id={press && id}
        className={classes}
        style={box.style}
        {...a11yProps(press ? { a11yRole: props.a11yRole, a11yHidden: props.a11yHidden } : props)}
      >
        {props.backgroundImage && <Backdrop props={props} theme={theme} />}
        {press && <PressTarget props={props} press={press} href={links?.press} labelledBy={id} />}
        <ThemeContext value={merged}>
          <ParentContext value={self}>{children}</ParentContext>
        </ThemeContext>
      </div>
    </>
  );
}

function Scroll({ props, children }: { props: Props; children: ReactNode }) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const dir = props.horizontal ? "row" : "column";
  const self = useFlexParent(dir, { gap: props.gap });
  const box = useBox(props, parent, (l) => ({
    ...flexBox,
    display: "flex",
    flexDirection: dir,
    [props.horizontal ? "overflowX" : "overflowY"]: "auto",
    ...paddingStyle(props, theme, l),
    ...(props.gap && { gap: spacing(theme, at(props.gap, l)) ?? 0 }),
    ...(props.horizontal && keepHeight(parent, l)),
    ...sizeStyle(props, parent, theme, l),
  }));
  return (
    <>
      {box.sheet}
      {/* A scrollable region must be reachable by keyboard. */}
      <div
        className={box.className}
        style={box.style}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard.
        tabIndex={0}
        {...a11yProps(props)}
      >
        <ParentContext value={self}>{children}</ParentContext>
      </div>
    </>
  );
}

function Spacer({ props }: { props: Props }) {
  const theme = useLook();
  const box = useBox(props, null, (l) => {
    const size = spacing(theme, at(props.size, l));
    return size === undefined ? { flexGrow: 1, flexShrink: 1, flexBasis: 0 } : { flexGrow: 0, flexShrink: 0, flexBasis: size };
  });
  return (
    <>
      {box.sheet}
      <div aria-hidden="true" className={box.className} style={box.style} />
    </>
  );
}

function Divider({ props }: { props: Props }) {
  const theme = useLook();
  const line = surfaceOf(theme, "border");
  const style: CSSProperties = {
    alignSelf: "stretch",
    flexShrink: 0,
    margin: 0,
    border: 0,
    ...(props.vertical ? { width: 1 } : { height: 1 }),
    background: line,
  };
  return <hr aria-orientation={props.vertical ? "vertical" : "horizontal"} style={style} />;
}

// ── Content ──

function Text({ props }: { props: Props }) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const box = useBox(props, parent, (l) => {
    const align = at<string>(props.align, l);
    return {
      ...(typography(theme, at(props.textStyle, l), at(props.tone, l), { props, level: l }) as Style),
      ...(align && { textAlign: align }),
      ...(props.lines && keepHeight(parent, l)),
      ...sizeStyle(props, parent, theme, l),
    };
  });
  const Tag = props.heading ? (`h${headingLevel(props.heading)}` as "h1") : "p";
  const style: CSSProperties = {
    ...(props.lines && { display: "-webkit-box", WebkitLineClamp: Number(props.lines) || undefined, WebkitBoxOrient: "vertical", overflow: "hidden" }),
    // Line breaks and spaces in the text are kept, as React Native keeps them.
    whiteSpace: "pre-wrap",
    ...box.style,
  };
  return (
    <>
      {box.sheet}
      <Tag className={box.className} style={style} {...a11yProps(props)}>
        {typeof props.text === "string" ? props.text : <Runs runs={props.text as Inline[]} theme={theme} />}
      </Tag>
    </>
  );
}

function Runs({ runs, theme }: { runs: Inline[] | undefined; theme: ThemeValues }) {
  const dispatch = useLinkDispatch();
  const hrefOf = useActionHref();
  return runs?.map((run, i) => {
    const look = runLook(theme, run);
    let node: ReactNode = run.text;
    if (hasMark(run, "code"))
      node = (
        <code
          style={{
            fontFamily: textStyleOf(theme, "code").family,
            ...(look.background === undefined && { background: surfaceOf(theme, "sunken") }),
            padding: "0 0.25em",
            borderRadius: radiusOf(theme, "sm"),
          }}
        >
          {node}
        </code>
      );
    if (hasMark(run, "bold")) node = <strong>{node}</strong>;
    if (hasMark(run, "italic")) node = <em>{node}</em>;
    if (hasMark(run, "underline")) node = <u>{node}</u>;
    if (hasMark(run, "strike")) node = <s>{node}</s>;
    const link = run.link;
    if (link) {
      const href = hrefOf(link);
      const open = () => dispatch(link);
      node = (
        <a
          {...(href
            ? linkProps(href, open)
            : { role: "link", tabIndex: 0, onClick: open, onKeyDown: (e: KeyboardEvent) => e.key === "Enter" && open() && e.preventDefault() })}
          style={{ color: look.color ?? toneOf(theme, "primary").color, textDecoration: "underline" }}
        >
          {node}
        </a>
      );
    }
    const style: CSSProperties = {
      ...(look.color !== undefined && { color: look.color }),
      ...(look.size !== undefined && { fontSize: look.size }),
      ...(look.weight !== undefined && { fontWeight: look.weight }),
      ...(look.family !== undefined && { fontFamily: look.family }),
      ...(look.letterSpacing !== undefined && { letterSpacing: look.letterSpacing }),
    };
    // A highlight is a `<mark>`, in the run's own colors rather than the browser's yellow and black.
    const highlighted = look.background !== undefined;
    const Tag = highlighted ? "mark" : "span";
    const own = highlighted ? { color: "inherit", ...style, background: look.background } : style;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: runs have no identity; they only change with the whole value.
      <Tag key={i} {...(Object.keys(own).length > 0 && { style: own })}>
        {node}
      </Tag>
    );
  });
}

/**
 * A heading's style in rich text: its level's text style in the content's color, and in the content's family when the
 * `RichText` sets one (`ownFamily`), which it inherits.
 */
function headingStyle(theme: ThemeValues, level: number, ownFamily: boolean): CSSProperties {
  const { color: _, fontFamily, ...rest } = typography(theme, HEADING_STYLES[level - 1]);
  return ownFamily || fontFamily === undefined ? rest : { ...rest, fontFamily };
}

/** A block's style with its own alignment over its `RichText`'s. */
function aligned(style: CSSProperties, block: Block): CSSProperties {
  const align = blockAlign(block);
  return align ? { ...style, textAlign: align } : style;
}

function Blocks({ blocks, theme, base, ownFamily }: { blocks: Block[]; theme: ThemeValues; base: CSSProperties; ownFamily: boolean }) {
  return blocks.map((block, i) => {
    const key = i;
    switch (block.type) {
      case "paragraph":
        return (
          <p key={key} style={aligned(base, block)}>
            <Runs runs={block.content} theme={theme} />
          </p>
        );
      case "heading": {
        const level = headingLevel(block.level);
        const Tag = `h${level}` as "h1";
        return (
          <Tag key={key} style={aligned({ ...base, ...headingStyle(theme, level, ownFamily) }, block)}>
            <Runs runs={block.content} theme={theme} />
          </Tag>
        );
      }
      case "quote":
        return (
          <blockquote key={key} style={aligned({ ...base, paddingLeft: spacing(theme, "md"), borderLeft: `3px solid ${surfaceOf(theme, "border")}` }, block)}>
            <Runs runs={block.content} theme={theme} />
          </blockquote>
        );
      case "divider":
        return <hr key={key} style={{ alignSelf: "stretch", flexShrink: 0, margin: 0, border: 0, height: 1, background: surfaceOf(theme, "border") }} />;
      case "code":
        return (
          <pre
            key={key}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region needs focus to be scrolled with the keyboard.
            tabIndex={0}
            style={{
              ...base,
              ...withoutColor(typography(theme, "code")),
              textAlign: "start",
              padding: spacing(theme, "sm"),
              background: surfaceOf(theme, "sunken"),
              borderRadius: radiusOf(theme, "md"),
              overflowX: "auto",
            }}
          >
            <code {...(block.language && { "data-language": block.language })}>{block.content?.map((r) => r.text).join("")}</code>
          </pre>
        );
      case "list": {
        const Tag = block.ordered ? "ol" : "ul";
        const start = block.ordered ? listStart(block) : 1;
        return (
          <Tag key={key} {...(start !== 1 && { start })} style={{ ...base, margin: 0, paddingLeft: spacing(theme, "lg") }}>
            {block.items.map((item, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: list items have no identity.
              <li key={j}>
                <Blocks blocks={item} theme={theme} base={{ ...base, margin: 0 }} ownFamily={ownFamily} />
              </li>
            ))}
          </Tag>
        );
      }
    }
  });
}

const BLOCK: CSSProperties = { margin: 0 };

function RichText({ props }: { props: Props }) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  // Paragraph-level typography, with the node's own font props, on the container: the blocks inherit it (headings
  // and code have their own sizes), and add their own margins through its gap.
  const box = useBox(props, parent, (l) => {
    const align = at<string>(props.align, l);
    return {
      ...(typography(theme, at(props.textStyle, l), at(props.tone, l), { props, level: l }) as Style),
      ...(align && { textAlign: align }),
      display: "flex",
      flexDirection: "column",
      gap: spacing(theme, "sm") ?? 0,
      ...sizeStyle(props, parent, theme, l),
    };
  });
  return (
    <>
      {box.sheet}
      <div className={box.className} style={{ whiteSpace: "pre-wrap", ...box.style }} {...a11yProps(props)}>
        <Blocks blocks={props.content.blocks} theme={theme} base={BLOCK} ownFamily={props.fontFamily !== undefined} />
      </div>
    </>
  );
}

/** The widest device pixel width `ref` has had (0 until it is measured): a smaller size never swaps in a lower resolution. */
function usePixels(ref: RefObject<HTMLElement | null>, width: (el: HTMLElement) => number): number {
  const [pixels, setPixels] = useState(0);
  const widthRef = useRef(width);
  useLayoutEffect(() => {
    widthRef.current = width;
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setPixels((prev) => Math.max(prev, Math.ceil(widthRef.current(el) * (window.devicePixelRatio || 1))));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return pixels;
}

/**
 * The source of an image in `ref`, at `width` CSS px. Until it is measured (server render, first paint) the browser
 * chooses from `srcSet`; then it is the one for the measured size, and a smaller size never swaps in a lower resolution.
 */
function useSource(ref: RefObject<HTMLElement | null>, m: Media, width: (el: HTMLElement) => number) {
  const pixels = usePixels(ref, width);
  const srcSet = m.sources?.length ? [...m.sources, { width: m.width, src: m.src }].map((s) => `${s.src} ${s.width}w`).join(", ") : undefined;
  return pixels > 0 || !srcSet ? { src: pickSource(m, pixels) } : { src: m.src, srcSet, sizes: "100vw" };
}

/**
 * The blurred placeholder of an image in `ref`, as background styles for it: decoded after hydration (server output
 * has the average color, and so the first paint and hydration agree), and gone once the image has loaded.
 */
function useBlur(ref: RefObject<HTMLImageElement | null>, m: Media, position: string) {
  const [blur, setBlur] = useState<string | undefined>();
  const [loaded, setLoaded] = useState(false);
  useLayoutEffect(() => {
    if (ref.current?.complete && ref.current.naturalWidth > 0) setLoaded(true);
    else setBlur(placeholderImage(m));
  }, [ref, m]);
  const style: CSSProperties | undefined =
    blur && !loaded ? { backgroundImage: `url("${blur}")`, backgroundSize: "cover", backgroundPosition: position } : undefined;
  return { style, onLoad: () => setLoaded(true) };
}

const LAYER: Style = { position: "absolute", inset: 0, zIndex: -1, width: "100%", height: "100%", borderRadius: "inherit" };

/** The image behind a Stack's content, under its overlay and then its gradient. */
function Backdrop({ props, theme }: { props: Props; theme: ThemeValues }) {
  const m = props.backgroundImage as Media;
  const ref = useRef<HTMLImageElement>(null);
  const gradient = useBox(props, null, (l) => ({ ...LAYER, backgroundImage: gradientOf(theme, at(props.gradient, l)) ?? "none" }));
  const overlay = useBox(props, null, (l) => ({
    ...LAYER,
    background: surfaceOf(theme, at(props.background, l) ?? "base"),
    opacity: at(props.overlay, l) ?? 0,
  }));
  // It covers the Stack, so a tall one shows the image wider than itself.
  const source = useSource(ref, m, (el) => Math.max(el.clientWidth, (el.clientHeight * m.width) / m.height));
  const blur = useBlur(ref, m, focalPosition(m));
  const layer = LAYER as CSSProperties;
  return (
    <>
      <img
        ref={ref}
        {...source}
        alt={m.alt}
        decoding="async"
        className={BEHIND_CLASS}
        onLoad={blur.onLoad}
        style={{ ...layer, objectFit: "cover", objectPosition: focalPosition(m), background: placeholderColor(m), ...blur.style }}
      />
      {anyAbove(props.overlay, 0) && (
        <>
          {overlay.sheet}
          <div aria-hidden="true" className={`${BEHIND_CLASS} ${overlay.className ?? ""}`.trim()} style={overlay.style} />
        </>
      )}
      {props.gradient !== undefined && (
        <>
          {gradient.sheet}
          <div aria-hidden="true" className={`${BEHIND_CLASS} ${gradient.className ?? ""}`.trim()} style={gradient.style} />
        </>
      )}
    </>
  );
}

const IMAGE: Style = { position: "absolute", inset: 0, width: "100%", height: "100%" };

function Image({ props, events }: { props: Props; events: { appear?: (() => void) | undefined } }) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const m = props.media as Media;
  const ref = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  useAppear(ref, events.appear);
  const sourced = useSource(ref, m, (el) => el.clientWidth);
  const blur = useBlur(img, m, focalPosition(m));
  const box = useBox(props, parent, (l) => ({
    ...mediaBox(props, `${m.width} / ${m.height}`, parent, theme, l),
    ...(placeholderColor(m) && { background: placeholderColor(m)! }),
  }));
  const fit = useBox(props, null, (l) => ({ ...IMAGE, objectFit: at<string>(props.fit, l) ?? "cover", objectPosition: focalPosition(m) }));
  return (
    <>
      {box.sheet}
      {fit.sheet}
      <div ref={ref} className={box.className} style={box.style}>
        <img
          ref={img}
          {...sourced}
          alt={m.alt}
          loading={props.priority ? "eager" : "lazy"}
          decoding="async"
          {...(props.priority && { fetchPriority: "high" as const })}
          className={fit.className}
          onLoad={blur.onLoad}
          style={blur.style ? { ...fit.style, ...blur.style } : fit.style}
          {...a11yProps(props)}
        />
      </div>
    </>
  );
}

/** The box of an Image or a Video: its aspect ratio, radius, opacity, and size in its parent. */
const mediaBox = (props: Props, ratio: string, parent: FlexParent | null, theme: ThemeValues, l: Level): Style => ({
  position: "relative",
  overflow: "hidden",
  aspectRatio: at<number>(props.aspect, l) ?? ratio,
  ...radiusStyle(props, theme, l),
  ...(at(props.opacity, l) !== undefined && { opacity: at<number>(props.opacity, l)! }),
  ...keepHeight(parent, l),
  ...sizeStyle({ ...props, width: props.width ?? "fill" }, parent, theme, l),
  ...keepRatio(parent, l),
});

const VIDEO_WIDTH = (el: HTMLElement) => el.clientWidth;

// Before the page has hydrated (or on a page that never does), the browser plays an `autoplay` video by itself, so
// motion is honored in CSS: for users who reduce it, the video is hidden under a still of its poster. Once hydrated,
// the device's `reducedMotion` decides, and the video has no `autoplay` for them (and its controls).
const VIDEO_CSS =
  ".viewdat-std-video-still{display:none}" +
  "@media (prefers-reduced-motion:reduce){.viewdat-std-video-auto>video{visibility:hidden}.viewdat-std-video-auto>.viewdat-std-video-still{display:block}}";

function Video({
  props,
  events,
}: {
  props: Props;
  events: { play?: (() => void) | undefined; end?: (() => void) | undefined; appear?: (() => void) | undefined };
}) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const v = props.video as VideoValue;
  const ref = useRef<HTMLDivElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  useAppear(ref, events.appear);
  // Users who reduce motion get the controls instead of a video that plays by itself.
  const reduced = useEnv("reducedMotion") === true;
  const autoplay = !!props.autoplay && !reduced;
  const controls = (props.controls ?? true) || (!!props.autoplay && reduced);
  const muted = !!props.muted || autoplay;
  const pixels = usePixels(ref, VIDEO_WIDTH);
  const box = useBox(props, parent, (l) => ({ ...mediaBox(props, `${v.width} / ${v.height}`, parent, theme, l), background: "#000000" }));
  const fit = useBox(props, null, (l) => ({ ...IMAGE, objectFit: at<string>(props.fit, l) ?? "contain" }));
  // `muted` is also a prop, so server output has the attribute and a page that never hydrates still autoplays (a
  // browser refuses to autoplay one with sound). A video React creates on the client gets it as a property, so it plays here.
  const wasAutoplay = useRef(autoplay);
  useLayoutEffect(() => {
    const el = player.current;
    if (!el) return;
    el.muted = muted;
    if (autoplay) {
      if (el.paused) el.play()?.catch(() => {});
    } else if (wasAutoplay.current && (!el.paused || el.currentTime > 0)) {
      // It autoplayed before the device said motion is reduced (server output, hydration): back to the poster.
      el.load();
    }
    wasAutoplay.current = autoplay;
  }, [autoplay, muted]);
  const poster = v.poster ? pickSource(v.poster, pixels || v.poster.width) : undefined;
  return (
    <>
      {box.sheet}
      {fit.sheet}
      {autoplay && (
        <style href="viewdat-std-video" precedence="viewdat">
          {VIDEO_CSS}
        </style>
      )}
      <div ref={ref} className={autoplay ? `${box.className ?? ""} viewdat-std-video-auto`.trim() : box.className} style={box.style}>
        <video
          ref={player}
          className={fit.className}
          style={fit.style}
          poster={poster}
          preload={autoplay ? "auto" : "metadata"}
          playsInline
          controls={controls}
          loop={!!props.loop}
          muted={muted}
          autoPlay={autoplay}
          // Captions from another origin load only with CORS.
          crossOrigin={v.captions?.length ? "anonymous" : undefined}
          onPlay={events.play}
          onEnded={events.end}
          {...(v.alt ? { "aria-label": v.alt } : !controls && { "aria-hidden": true })}
          {...a11yProps(props)}
        >
          {v.sources.map((source) => (
            <source key={source.src} src={source.src} type={source.type} />
          ))}
          {v.captions?.map((c) => (
            <track key={c.src} kind="captions" src={c.src} srcLang={c.lang} label={c.label} default={c.default} />
          ))}
        </video>
        {autoplay && poster && (
          // The still shown instead to users who reduce motion, until the page hydrates: lazy, so no one else loads it.
          <img src={poster} alt="" aria-hidden="true" loading="lazy" className={`viewdat-std-video-still ${fit.className ?? ""}`.trim()} style={fit.style} />
        )}
      </div>
    </>
  );
}

/**
 * What an embedded page may do: run scripts in its own origin, submit forms, open popups (a map's "open in Maps"),
 * which leave the sandbox, and play fullscreen. Never navigate the app's page.
 */
const EMBED_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-presentation";
const EMBED_ALLOW = "fullscreen; picture-in-picture; encrypted-media";

/** An Embed's box: the free width, and `aspect` (16:9 by default) at levels with no `height`. */
const embedBox = (props: Props, parent: FlexParent | null, theme: ThemeValues, l: Level): Style => {
  const height = at(props.height, l) !== undefined;
  return {
    display: "block",
    border: 0,
    overflow: "hidden",
    ...(!height && { aspectRatio: at<number>(props.aspect, l) ?? "16 / 9" }),
    ...radiusStyle(props, theme, l),
    ...(!height && keepHeight(parent, l)),
    ...sizeStyle({ ...props, width: props.width ?? "fill" }, parent, theme, l),
    ...(!height && keepRatio(parent, l)),
  };
};

/** Another view, loaded in its own request, in a column box like a Stack's. */
function Region({ props }: { props: Props }) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const self = useFlexParent("column", {});
  const box = useBox(props, parent, (l) => ({ ...flexBox, display: "flex", flexDirection: "column", ...sizeStyle(props, parent, theme, l) }));
  return (
    <>
      {box.sheet}
      <div className={box.className} style={box.style}>
        <ParentContext value={self}>
          <NestedView path={props.path as string} />
        </ParentContext>
      </div>
    </>
  );
}

function Embed({ props, events, embeds }: { props: Props; events: { appear?: (() => void) | undefined }; embeds: StdOptions["embeds"] }) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const ref = useRef<HTMLIFrameElement>(null);
  useAppear(ref, events.appear);
  const box = useBox(props, parent, (l) => embedBox(props, parent, theme, l));
  const allowed = useEmbedAllowed(props.url, embeds);
  // A page the app doesn't allow is never loaded: the document can't put just any site in front of its users.
  if (!allowed) return null;
  return (
    <>
      {box.sheet}
      <iframe
        ref={ref}
        src={props.url}
        title={props.title}
        className={box.className}
        style={box.style}
        sandbox={EMBED_SANDBOX}
        allow={EMBED_ALLOW}
        allowFullScreen
        loading="lazy"
        referrerPolicy="strict-origin-when-cross-origin"
        {...a11yProps(props)}
      />
    </>
  );
}

function Icon({ props, icons }: { props: Props; icons: NonNullable<StdOptions["icons"]> }) {
  const theme = useLook();
  const size = props.size ?? 20;
  // A tone that changes with the breakpoint is the element's CSS color, which the glyph follows as `currentColor`.
  const box = useBox(props, null, (l) => ({ display: "inline-flex", flexShrink: 0, width: size, height: size, color: toneOf(theme, at(props.tone, l)).color }));
  const Glyph = icons[props.name];
  if (!Glyph) return null;
  const color = isBreakpointMap(props.tone) ? "currentColor" : toneOf(theme, props.tone).color;
  const attrs = a11yProps(props);
  // Decorative unless it has a label.
  return (
    <>
      {box.sheet}
      <span {...(props.a11yLabel ? { role: "img" } : { "aria-hidden": true })} {...attrs} className={box.className} style={box.style}>
        <Glyph size={size} color={color} />
      </span>
    </>
  );
}

// ── Inputs ──

const Spinner = ({ size, color }: { size: number; color: string }) => (
  <svg aria-hidden="true" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round">
    <path d="M8 1.5a6.5 6.5 0 1 1-6.5 6.5">
      <animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur="0.8s" repeatCount="indefinite" />
    </path>
  </svg>
);

function Button({ props, events, links, icons }: { props: Props; events: PressEvents; links?: PressLinks; icons: NonNullable<StdOptions["icons"]> }) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const ref = useRef<HTMLElement>(null);
  useAppear(ref, events.appear);
  const inert = props.disabled || props.busy;
  /** The colors of the tone and variant at a level. */
  const paint = (l: Level): Style => {
    const tone = toneOf(theme, at(props.tone, l) ?? "primary");
    const variant = at<string>(props.variant, l) ?? "solid";
    return {
      border: variant === "outline" ? `1px solid ${tone.color}` : "1px solid transparent",
      background: variant === "solid" ? tone.color : "transparent",
      color: variant === "solid" ? tone.onColor : tone.color,
    };
  };
  const box = useBox(props, parent, (l) => ({ ...paint(l), ...sizeStyle(props, parent, theme, l) }));
  // With colors that change with the breakpoint, the spinner and the glyph follow the element's CSS color.
  const fg = isBreakpointMap(props.tone) || isBreakpointMap(props.variant) ? "currentColor" : String(paint(BASE).color);
  const Glyph = props.icon ? icons[props.icon] : undefined;
  const style: CSSProperties = {
    // A button has its own font and alignment by default, and a link doesn't: the same for both.
    fontFamily: "inherit",
    textAlign: "center",
    // Without the label style's color: the paint's (inline, or from the stylesheet) is the button's.
    ...withoutColor(typography(theme, "label")),
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing(theme, "sm"),
    boxSizing: "border-box",
    padding: `${spacing(theme, "sm")}px ${spacing(theme, "md")}px`,
    borderRadius: radiusOf(theme, "md"),
    cursor: props.disabled ? "not-allowed" : inert ? "progress" : "pointer",
    opacity: props.disabled ? 0.5 : 1,
    ...box.style,
  };
  // A press that only goes to a URL is a link: it can be followed, copied, and opened in a new tab. A disabled link
  // doesn't exist in HTML, so that stays a button.
  const href = props.disabled ? undefined : links?.press;
  const press = inert ? undefined : events.press;
  const attrs = {
    className: box.className,
    // A busy button stays focusable (and announced) but doesn't act.
    "aria-busy": props.busy || undefined,
    "aria-disabled": props.busy || undefined,
    ...a11yProps(props),
  };
  const content = (
    <>
      {props.busy ? <Spinner size={16} color={fg} /> : Glyph && <Glyph size={16} color={fg} />}
      {props.label}
    </>
  );
  return (
    <>
      {box.sheet}
      {href ? (
        <a ref={ref as Ref<HTMLAnchorElement>} style={{ ...style, textDecoration: "none" }} {...attrs} {...linkProps(href, () => press?.())}>
          {content}
        </a>
      ) : (
        <button ref={ref as Ref<HTMLButtonElement>} type="button" style={style} disabled={props.disabled} {...attrs} onClick={press}>
          {content}
        </button>
      )}
    </>
  );
}

function Validation({ id, text, theme }: { id: string; text: string | undefined; theme: ThemeValues }) {
  return text ? (
    <div id={id} role="alert" style={{ ...typography(theme, "caption", "danger") }}>
      {text}
    </div>
  ) : null;
}

/** The box of a text field, a select, and a date field. */
const inputStyle = (theme: ThemeValues, error: string | undefined): CSSProperties => ({
  ...typography(theme, "body"),
  boxSizing: "border-box",
  width: "100%",
  padding: `${spacing(theme, "sm")}px ${spacing(theme, "md")}px`,
  borderRadius: radiusOf(theme, "md"),
  border: `1px solid ${error ? toneOf(theme, "danger").color : surfaceOf(theme, "border")}`,
  background: surfaceOf(theme, "base"),
});

/** A labelled field: its label, the control, and its validation message, laid out in its parent like any node. */
function Field({ props, id, children }: { props: Props; id: string; children: ReactNode }) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const box = useBox(props, parent, (l) => ({
    ...flexBox,
    display: "flex",
    flexDirection: "column",
    gap: spacing(theme, "xs") ?? 0,
    ...sizeStyle(props, parent, theme, l),
  }));
  return (
    <>
      {box.sheet}
      <div className={box.className} style={box.style}>
        {props.label && (
          <label htmlFor={id} style={typography(theme, "label")}>
            {props.label}
          </label>
        )}
        {children}
        <Validation id={`${id}-error`} text={props.error} theme={theme} />
      </div>
    </>
  );
}

function Select({ props, bind, events }: { props: Props; bind: { value?: ((v: string) => void) | undefined }; events: { change?: (() => void) | undefined } }) {
  const theme = useLook();
  const id = useId();
  const options: { value: string; label: string; disabled?: boolean }[] = props.options ?? [];
  const value: string = props.value ?? "";
  // Nothing chosen (or a value that isn't an option): the placeholder, which can't be chosen back.
  const none = !options.some((o) => o.value === value);
  useHydratedInput(id, none ? "" : value, bind.value, (el) => (el as HTMLSelectElement).value);
  return (
    <Field props={props} id={id}>
      <select
        id={id}
        value={none ? "" : value}
        // A select can't be read-only: bound to a literal, it is disabled.
        disabled={props.disabled || !bind.value}
        aria-invalid={props.error ? true : undefined}
        aria-describedby={props.error ? `${id}-error` : undefined}
        style={{ ...inputStyle(theme, props.error), ...(none && { color: toneOf(theme, "muted").color }) }}
        onChange={(e) => {
          bind.value?.(e.target.value);
          events.change?.();
        }}
        {...a11yProps(props)}
      >
        {none && (
          <option value="" disabled>
            {props.placeholder ?? ""}
          </option>
        )}
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled} style={{ color: toneOf(theme, "neutral").color }}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

function DateField({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { value?: ((v: string) => void) | undefined };
  events: { change?: (() => void) | undefined };
}) {
  const theme = useLook();
  const id = useId();
  const value = parseDate(props.value) ? (props.value as string) : "";
  useHydratedInput(id, value, bind.value, (el) => (el as HTMLInputElement).value);
  return (
    <Field props={props} id={id}>
      <input
        id={id}
        type="date"
        value={value}
        min={parseDate(props.min) ? props.min : undefined}
        max={parseDate(props.max) ? props.max : undefined}
        disabled={props.disabled}
        readOnly={!bind.value}
        aria-invalid={props.error ? true : undefined}
        aria-describedby={props.error ? `${id}-error` : undefined}
        style={inputStyle(theme, props.error)}
        onChange={(e) => {
          bind.value?.(e.target.value);
          events.change?.();
        }}
        {...a11yProps(props)}
      />
    </Field>
  );
}

const INPUT_TYPES = { text: "text", email: "email", number: "text", phone: "tel", url: "url", search: "search" } as const;

function TextField({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { value?: ((v: string) => void) | undefined };
  events: { change?: (() => void) | undefined; submit?: (() => void) | undefined };
}) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const id = useId();
  const errorId = `${id}-error`;
  const box = useBox(props, parent, (l) => ({
    ...flexBox,
    display: "flex",
    flexDirection: "column",
    gap: spacing(theme, "xs") ?? 0,
    ...sizeStyle(props, parent, theme, l),
  }));
  useHydratedInput(id, props.value ?? "", bind.value, (el) => (el as HTMLInputElement).value);
  const common = {
    id,
    value: props.value ?? "", // cleared: an absent value would leave the old text
    placeholder: props.placeholder,
    disabled: props.disabled,
    readOnly: !bind.value,
    "aria-invalid": props.error ? true : undefined,
    "aria-describedby": props.error ? errorId : undefined,
    style: inputStyle(theme, props.error),
    ...a11yProps(props),
  };
  const change = (value: string) => {
    bind.value?.(value);
    events.change?.();
  };
  return (
    <>
      {box.sheet}
      <div className={box.className} style={box.style}>
        {props.label && (
          <label htmlFor={id} style={typography(theme, "label")}>
            {props.label}
          </label>
        )}
        {props.multiline ? (
          <textarea {...common} rows={3} onChange={(e) => change(e.target.value)} />
        ) : (
          <input
            {...common}
            type={props.secure ? "password" : INPUT_TYPES[props.keyboard as keyof typeof INPUT_TYPES]}
            inputMode={props.keyboard === "number" ? "decimal" : undefined}
            enterKeyHint={events.submit ? "go" : undefined}
            onChange={(e) => change(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) events.submit?.();
            }}
          />
        )}
        <Validation id={errorId} text={props.error} theme={theme} />
      </div>
    </>
  );
}

function Checkbox({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { checked?: ((v: boolean) => void) | undefined };
  events: { change?: (() => void) | undefined };
}) {
  const theme = useLook();
  const id = useId();
  const errorId = `${id}-error`;
  useHydratedInput(id, !!props.checked, bind.checked, (el) => (el as HTMLInputElement).checked);
  return (
    <div>
      <label
        style={{
          ...typography(theme, "body"),
          display: "inline-flex",
          alignItems: "center",
          gap: spacing(theme, "sm"),
          cursor: props.disabled ? "not-allowed" : "pointer",
        }}
      >
        <input
          id={id}
          type="checkbox"
          checked={!!props.checked}
          // Bound to a literal: nothing to write to.
          disabled={props.disabled || !bind.checked}
          aria-invalid={props.error ? true : undefined}
          aria-describedby={props.error ? errorId : undefined}
          style={{ accentColor: toneOf(theme, "primary").color, width: 18, height: 18, margin: 0 }}
          onChange={(e) => {
            bind.checked?.(e.target.checked);
            events.change?.();
          }}
          {...a11yProps(props)}
        />
        {props.label}
      </label>
      <Validation id={errorId} text={props.error} theme={theme} />
    </div>
  );
}

function Switch({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { checked?: ((v: boolean) => void) | undefined };
  events: { change?: (() => void) | undefined };
}) {
  const theme = useLook();
  const id = useId();
  const errorId = `${id}-error`;
  const on = !!props.checked;
  const dead = props.disabled || !bind.checked;
  const toggle = () => {
    bind.checked?.(!on);
    events.change?.();
  };
  return (
    <div>
      <div style={{ display: "inline-flex", alignItems: "center", gap: spacing(theme, "sm") }}>
        <button
          id={id}
          type="button"
          role="switch"
          aria-checked={on}
          aria-invalid={props.error ? true : undefined}
          aria-describedby={props.error ? errorId : undefined}
          disabled={dead}
          onClick={toggle}
          style={{
            position: "relative",
            flexShrink: 0,
            width: 44,
            height: 24,
            padding: 0,
            border: "none",
            borderRadius: 12,
            cursor: dead ? "not-allowed" : "pointer",
            opacity: dead ? 0.5 : 1,
            background: on ? toneOf(theme, "primary").color : surfaceOf(theme, "border"),
          }}
          {...a11yProps(props)}
        >
          <span
            aria-hidden="true"
            style={{
              position: "absolute",
              top: 2,
              left: on ? 22 : 2,
              width: 20,
              height: 20,
              borderRadius: "50%",
              background: "#ffffff",
              transition: "left 120ms",
            }}
          />
        </button>
        {props.label && (
          <label htmlFor={id} style={typography(theme, "body")}>
            {props.label}
          </label>
        )}
      </div>
      <Validation id={errorId} text={props.error} theme={theme} />
    </div>
  );
}

/**
 * The implementations of the std components for the web (`@viewdat/react-dom`). Layout reads the `space`, `radius`, `surface`, `tone`,
 * `textStyle`, and `breakpoint` values of the nearest view's theme (the default `stdTheme` fills what an app theme lacks).
 */
export function stdComponents(options: StdOptions = {}): RegistryImpls<Std> {
  const icons = options.icons ?? {};
  // Pressable parts and inline links render navigate and openUrl as <a href>, which work before hydration.
  const press = { links: ["press"] };
  return {
    Stack: staticBehavior(Stack, press),
    Scroll,
    Spacer,
    Divider,
    Text: staticBehavior(Text, { links: ["text"] }),
    RichText: staticBehavior(RichText, { links: ["content"] }),
    Image,
    Video,
    // biome-ignore lint/correctness/noComponentHookFactories: built once per registry, not per render.
    Icon: (p: any) => <Icon {...p} icons={icons} />,
    // biome-ignore lint/correctness/noComponentHookFactories: built once per registry, not per render.
    Embed: (p: any) => <Embed {...p} embeds={options.embeds} />,
    Region: staticBehavior(Region, { needsScript: true }), // its view loads in the browser
    Button: staticBehavior((p: any) => <Button {...p} icons={icons} />, press),
    TextField,
    Select,
    DateField,
    Checkbox,
    Switch,
  } as never;
}

/** The std registry: `createRegistry(std, stdComponents(options))`. An app that includes `std` in its own catalog builds its registry from `stdComponents` and its own components instead. */
export function createStdRegistry(options: StdOptions = {}): ViewdatRegistry<Std> {
  return createRegistry(stdRuntime, stdComponents(options));
}
