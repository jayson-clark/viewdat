import { useContext, useId, useRef, type CSSProperties } from "react";
import { a11yProps, useAppear } from "@viewdat/react-dom";
import type { PartProps } from "../components.js";
import {
  at,
  isLayered,
  keepHeight,
  paddingStyle,
  ParentContext,
  sizeStyle,
  spacing,
  stackStyle,
  surfaceOf,
  useLook,
  withScheme,
  type Props,
  type Style,
} from "../layout.js";
import { NestedView, ThemeContext, useSchemeTheme } from "@viewdat/react/internal";
import { BEHIND_CLASS, flexBox, linkProps, useBox, useFlexParent } from "./box.js";
import { Backdrop } from "./media.js";

/** A container with layers behind its content, or over its first child. */
const BEHIND: Style = { position: "relative", isolation: "isolate" };

/**
 * The children of a layered Stack after its first: not its own layers, and not the stylesheets React may put among
 * the children in server output.
 */
const NOT_CONTENT = `.${BEHIND_CLASS},style,link,script,template`;

const LATER_LAYERS = `>:not(${NOT_CONTENT})~:not(${NOT_CONTENT})`;

/** Important: a child's own inline position (a Stack with layers of its own is `relative`) mustn't keep it in the flow. */
const LAYER_OVER: Style = { position: "absolute !important", inset: "0 !important" };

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

export function Stack({ props, children, events = {}, links }: PartProps<"Stack">) {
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

export function Scroll({ props, children }: PartProps<"Scroll">) {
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

export function Spacer({ props }: PartProps<"Spacer">) {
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

export function Divider({ props }: PartProps<"Divider">) {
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

/** Another view, loaded in its own request, in a column box like a Stack's. */
export function Region({ props }: PartProps<"Region">) {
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
