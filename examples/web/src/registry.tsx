import { useLayoutEffect, useRef, type ComponentType, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { catalog } from "@example/catalog/client";
import { shopTheme } from "@example/catalog/theme";
import type { ThemeValues } from "@viewdat/catalog";
import {
  a11yProps,
  createRegistry,
  defineActions,
  useAppear,
  useDeferred,
  usePlaceholderHeight,
  useTheme,
  type ViewdatComponentProps,
} from "@viewdat/react-dom";
import { stdTheme, type ToneValue } from "@viewdat/std/client";
import { stdComponents } from "@viewdat/std/web";
import { toast } from "./toast.js";

/** The app's built-in theme: std's values plus the app's own `elevation` group (shared with the native app). */
export const theme = shopTheme;

// ── Theme values ─────────────────────────────────────────────────────────────
// The app's own components read the same theme as std's (`useTheme()` merges the view's server theme), so a server
// theme such as `shop@1` restyles them together.

const space = (t: ThemeValues, name?: string): number | undefined =>
  name ? ((t.space?.[name] ?? stdTheme.space[name as keyof typeof stdTheme.space]) as number) : undefined;
const toneOf = (t: ThemeValues, name = "neutral"): ToneValue => (t.tone?.[name] ?? stdTheme.tone[name as keyof typeof stdTheme.tone]) as ToneValue;
const surfaceOf = (t: ThemeValues, name: keyof typeof stdTheme.surface): string => (t.surface?.[name] ?? stdTheme.surface[name]) as string;
const radiusOf = (t: ThemeValues, name: keyof typeof stdTheme.radius): number => (t.radius?.[name] ?? stdTheme.radius[name]) as number;
const shadow = (t: ThemeValues, name = "flat"): CSSProperties["boxShadow"] => {
  const depth = (t.elevation?.[name] as number | undefined) ?? 0;
  return depth ? `0 ${depth / 2}px ${depth * 2}px rgb(0 0 0 / 0.16)` : undefined;
};

/** The std components, which the app's own compose and wrap. */
// The pages std's Embed may show: the /std view's map. Any other Embed renders nothing.
const std = stdComponents({ embeds: ["https://www.openstreetmap.org/export/embed.html"] });
type Part = ComponentType<{ props: object; events?: object; children?: ReactNode }>;
const { Stack: StdStack, Image: StdImage, Text: StdText } = std as unknown as Record<"Stack" | "Image" | "Text", Part>;

const stack = (p: ViewdatComponentProps<typeof catalog, "Stack">) => <StdStack {...p} />;

/**
 * Stack, Text, Button, TextField, Checkbox, Divider, and Image come from std; the registry adds the app's own
 * components (Screen, Card, List, ListItem, Badge, Skeleton, PagePlaceholder, ProductCard) next to them.
 */
export const registry = createRegistry(catalog, {
  ...std,
  // std's Stack, wrapped for the feed: a page records its height so the placeholder that replaces it can reserve it.
  Stack: (p) => (p.node.id?.startsWith("page-") ? <PageStack {...p} /> : stack(p)),
  Screen: ({ props, children }) => <ScreenView title={props.title}>{children}</ScreenView>,
  // A pressable card holds block content (stacks, images), which a <button> may not contain:
  // a div with the button role and keyboard activation instead.
  Card: ({ props, events, children }) => {
    const t = useTheme();
    const style: CSSProperties = {
      display: "block",
      width: "100%",
      boxSizing: "border-box",
      textAlign: "left",
      font: "inherit",
      padding: space(t, props.padding),
      background: surfaceOf(t, "raised"),
      color: toneOf(t).color,
      border: `1px solid ${surfaceOf(t, "border")}`,
      borderRadius: radiusOf(t, "lg"),
      boxShadow: shadow(t, props.elevation),
    };
    return events.press ? (
      // biome-ignore lint/a11y/useSemanticElements: a <button> may not contain the card's block content.
      <div className="pressable" role="button" tabIndex={0} style={style} onClick={events.press} onKeyDown={activateOnKey(events.press)} {...a11yProps(props)}>
        {children}
      </div>
    ) : (
      <section style={style} {...a11yProps(props)}>
        {children}
      </section>
    );
  },
  List: ({ props, children, slots, events }) => {
    const t = useTheme();
    return (
      <div className="list" style={{ gap: space(t, props.gap) }}>
        {slots.header}
        {children.length ? children : slots.empty}
        {events.endReached ? <EndSentinel onReached={events.endReached} /> : null}
      </div>
    );
  },
  ListItem: ({ props, children, events, node }) => {
    const t = useTheme();
    const ref = useRef<HTMLDivElement>(null);
    useAppear(ref, events.appear);
    const style: CSSProperties = {
      padding: `${space(t, "sm")}px ${space(t, "md")}px`,
      background: surfaceOf(t, "raised"),
      border: `1px solid ${surfaceOf(t, "border")}`,
      borderRadius: radiusOf(t, "md"),
    };
    const content = (
      <>
        <div className="list-item-text">
          <strong>{props.title}</strong>
          {props.subtitle ? <span style={{ color: toneOf(t, "muted").color }}>{props.subtitle}</span> : null}
        </div>
        {props.trailing ? <span style={{ color: toneOf(t, "muted").color }}>{props.trailing}</span> : null}
        {children}
      </>
    );
    if (!events.press)
      return (
        <div ref={ref} className="list-item" style={style} data-viewdat-id={node.id} {...a11yProps(props)}>
          {content}
        </div>
      );
    // A row navigates: a link role with Enter activation.
    return (
      // biome-ignore lint/a11y/useSemanticElements: the row runs a Viewdat action, not an href, so an <a> would be a link without a destination.
      <div
        ref={ref}
        className="list-item pressable"
        style={style}
        data-viewdat-id={node.id}
        role="link"
        tabIndex={0}
        onClick={events.press}
        onKeyDown={activateOnKey(events.press, ["Enter"])}
        {...a11yProps(props)}
      >
        {content}
      </div>
    );
  },
  Badge: ({ props }) => {
    const t = useTheme();
    const tone = toneOf(t, props.tone);
    const solid = props.tone !== undefined && props.tone !== "neutral";
    return (
      <span className="badge" style={{ background: solid ? tone.color : tone.subtle, color: solid ? tone.onColor : tone.color }}>
        {props.count}
      </span>
    );
  },
  Skeleton: ({ props, events, node }) => {
    const ref = useRef<HTMLDivElement>(null);
    useAppear(ref, events.appear);
    const t = useTheme();
    // A deferred part that never arrived (progressive documents): offer a retry instead of shimmering forever.
    const { failed, retry } = useDeferred(node);
    if (failed)
      return (
        <div className="skeleton-failed" role="alert" style={{ color: toneOf(t, "muted").color }}>
          Couldn't load this.{" "}
          <button type="button" onClick={retry}>
            Retry
          </button>
        </div>
      );
    return (
      <div ref={ref} className="skeleton" aria-busy>
        {Array.from({ length: props.lines ?? 3 }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: identical placeholder lines; the position is the identity.
          <div key={i} className="skeleton-line" style={shimmer(t)} />
        ))}
      </div>
    );
  },
  PagePlaceholder: ({ props, events, node }) => {
    const ref = useRef<HTMLDivElement>(null);
    useAppear(ref, events.appear);
    const t = useTheme();
    // The height the real page last had (same id), so swapping it for this placeholder doesn't move the scroll position.
    const { height } = usePlaceholderHeight(node);
    return <div ref={ref} className="page-placeholder" style={{ ...shimmer(t), height: height ?? props.estimatedHeight }} aria-hidden />;
  },
  // Extends std: a product tile built from std's Image, Text, and Stack, so it follows the same theme and the same
  // server theme overrides as std's own components. Only the tile (surface, border, shadow, badge) is the app's.
  ProductCard: ({ props, events }) => {
    const t = useTheme();
    const style: CSSProperties = {
      background: surfaceOf(t, "raised"),
      border: `1px solid ${surfaceOf(t, "border")}`,
      borderRadius: radiusOf(t, "lg"),
      boxShadow: shadow(t, props.elevation),
    };
    const content = (
      <>
        <div>
          <StdImage props={{ media: props.image, aspect: 1.6, radius: "md" }} events={{}} />
        </div>
        <StdStack props={{ direction: "row", justify: "between", align: "center", gap: "sm" }} events={{}}>
          <StdText props={{ text: props.name, textStyle: "label", lines: 1 }} />
          {props.badge ? (
            <span className="badge" style={{ background: toneOf(t, "primary").subtle, color: toneOf(t, "primary").color }}>
              {props.badge}
            </span>
          ) : null}
        </StdStack>
        <StdText props={{ text: props.price, textStyle: "body", tone: "primary" }} />
      </>
    );
    const { press } = events;
    return press ? (
      // biome-ignore lint/a11y/useSemanticElements: a <button> may not contain the card's block content.
      <div className="product-card pressable" role="button" tabIndex={0} style={style} onClick={press} onKeyDown={activateOnKey(press)} {...a11yProps(props)}>
        {content}
      </div>
    ) : (
      <div className="product-card" style={style} {...a11yProps(props)}>
        {content}
      </div>
    );
  },
});

const shimmer = (t: ThemeValues): CSSProperties => ({
  background: `linear-gradient(90deg, ${surfaceOf(t, "sunken")}, ${surfaceOf(t, "raised")}, ${surfaceOf(t, "sunken")})`,
  backgroundSize: "200% 100%",
});

function ScreenView({ title, children }: { title: string | undefined; children: ReactNode }) {
  const t = useTheme();
  return (
    <main className="screen" aria-label={title} style={{ background: surfaceOf(t, "base"), color: toneOf(t).color }}>
      <div className="screen-inner">{children}</div>
    </main>
  );
}

/** A windowed feed page: records its height, so the placeholder that later replaces it (same id) reserves the same space. */
function PageStack(p: ViewdatComponentProps<typeof catalog, "Stack">) {
  const ref = useRef<HTMLDivElement>(null);
  const { record } = usePlaceholderHeight(p.node);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => record(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [record]);
  return (
    <div ref={ref}>
      <StdStack {...p} />
    </div>
  );
}

/** Keyboard activation for elements with a button (Enter, Space) or link (Enter) role. */
function activateOnKey(fn: () => void, keys = ["Enter", " "]) {
  return (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || !keys.includes(e.key)) return;
    e.preventDefault();
    fn();
  };
}

/** Fires the list's endReached when the bottom of the list scrolls into view. */
function EndSentinel({ onReached }: { onReached: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useAppear(ref, onReached);
  return <div ref={ref} className="end-sentinel" />;
}

export const actions = defineActions(catalog, {
  "toast.show": ({ text, tone }) => toast(text, tone),
});
