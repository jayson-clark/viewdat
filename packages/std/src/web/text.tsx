import { useContext, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { ThemeValues } from "@viewdat/catalog";
import { a11yProps } from "@viewdat/react-dom";
import type { PartProps } from "../components.js";
import {
  at,
  keepHeight,
  ParentContext,
  radiusOf,
  sizeStyle,
  spacing,
  surfaceOf,
  textStyleOf,
  toneOf,
  useLook,
  withFont,
  type Level,
  type Props,
  type Style,
} from "../layout.js";
import { useActionHref } from "@viewdat/react/internal";
import { useLinkDispatch } from "../link.js";
import { blockAlign, hasMark, HEADING_STYLES, headingLevel, listStart, runLook } from "../rich.js";
import type { Block, Inline } from "../schema.js";
import { linkProps, useBox } from "./box.js";

/** A text style and tone as CSS; with `own`, the node's own font props over the style, at that level. */
export function typography(theme: ThemeValues, name: string | undefined, tone?: unknown, own?: { props: Props; level: Level }): CSSProperties {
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

export const withoutColor = ({ color: _, ...rest }: CSSProperties): CSSProperties => rest;

export function Text({ props }: PartProps<"Text">) {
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

export function RichText({ props }: PartProps<"RichText">) {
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
