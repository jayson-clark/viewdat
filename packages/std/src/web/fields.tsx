import { useContext, useId, useRef, type CSSProperties, type ReactNode, type Ref } from "react";
import type { ThemeValues } from "@viewdat/catalog";
import { a11yProps, useAppear, useHydratedInput } from "@viewdat/react-dom";
import type { PartProps } from "../components.js";
import { at, glyphOf, BASE, ParentContext, radiusOf, sizeStyle, spacing, surfaceOf, toneOf, useLook, type Level, type Props, type Style } from "../layout.js";
import { parseDate } from "../date.js";
import { isBreakpointMap } from "@viewdat/catalog/runtime";
import type { StdOptions } from "../types.js";
import { flexBox, linkProps, useBox } from "./box.js";
import { typography, withoutColor } from "./text.js";

// Motion is in stylesheets, so a media query honors the user's reduced motion on a page that hasn't hydrated too. The
// spinner then fades in place, which still shows that something is going on, and the switch's knob doesn't slide.
const SPINNER_CSS =
  "@keyframes viewdat-std-spin{to{transform:rotate(360deg)}}@keyframes viewdat-std-pulse{50%{opacity:.3}}" +
  ".viewdat-std-spinner{animation:viewdat-std-spin .8s linear infinite}" +
  "@media (prefers-reduced-motion:reduce){.viewdat-std-spinner{animation:viewdat-std-pulse 2s ease-in-out infinite}}";
const KNOB_CSS = "@media (prefers-reduced-motion:no-preference){.viewdat-std-knob{transition:left 120ms}}";

const Spinner = ({ size, color }: { size: number; color: string }) => (
  <>
    <style href="viewdat-std-spinner" precedence="viewdat">
      {SPINNER_CSS}
    </style>
    <svg
      aria-hidden="true"
      className="viewdat-std-spinner"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke={color}
      strokeWidth="2"
      strokeLinecap="round"
    >
      <path d="M8 1.5a6.5 6.5 0 1 1-6.5 6.5" />
    </svg>
  </>
);

export function Button({ props, events = {}, links, icons }: PartProps<"Button"> & { icons: NonNullable<StdOptions["icons"]> }) {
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
  const Glyph = glyphOf(icons, props.icon);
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

/** The validation message of the control `id`. */
function Validation({ id, text, theme }: { id: string; text: string | undefined; theme: ThemeValues }) {
  return text ? (
    <div id={`${id}-error`} role="alert" style={{ ...typography(theme, "caption", "danger") }}>
      {text}
    </div>
  ) : null;
}

/** What a control with a validation message says of it: invalid, and described by the message. */
const invalid = (id: string, error: string | undefined) => ({
  "aria-invalid": error ? true : undefined,
  "aria-describedby": error ? `${id}-error` : undefined,
});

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
        <Validation id={id} text={props.error} theme={theme} />
      </div>
    </>
  );
}

export function Select({ props, bind = {}, events = {} }: PartProps<"Select">) {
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
        {...invalid(id, props.error)}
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

export function DateField({ props, bind = {}, events = {} }: PartProps<"DateField">) {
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
        {...invalid(id, props.error)}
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

export function TextField({ props, bind = {}, events = {} }: PartProps<"TextField">) {
  const theme = useLook();
  const id = useId();
  useHydratedInput(id, props.value ?? "", bind.value, (el) => (el as HTMLInputElement).value);
  const common = {
    id,
    value: props.value ?? "", // cleared: an absent value would leave the old text
    placeholder: props.placeholder,
    disabled: props.disabled,
    readOnly: !bind.value,
    ...invalid(id, props.error),
    style: inputStyle(theme, props.error),
    ...a11yProps(props),
  };
  const change = (value: string) => {
    bind.value?.(value);
    events.change?.();
  };
  return (
    <Field props={props} id={id}>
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
    </Field>
  );
}

export function Checkbox({ props, bind = {}, events = {} }: PartProps<"Checkbox">) {
  const theme = useLook();
  const id = useId();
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
          {...invalid(id, props.error)}
          style={{ accentColor: toneOf(theme, "primary").color, width: 18, height: 18, margin: 0 }}
          onChange={(e) => {
            bind.checked?.(e.target.checked);
            events.change?.();
          }}
          {...a11yProps(props)}
        />
        {props.label}
      </label>
      <Validation id={id} text={props.error} theme={theme} />
    </div>
  );
}

export function Switch({ props, bind = {}, events = {} }: PartProps<"Switch">) {
  const theme = useLook();
  const id = useId();
  const on = !!props.checked;
  const dead = props.disabled || !bind.checked;
  const toggle = () => {
    bind.checked?.(!on);
    events.change?.();
  };
  return (
    <div>
      <style href="viewdat-std-knob" precedence="viewdat">
        {KNOB_CSS}
      </style>
      <div style={{ display: "inline-flex", alignItems: "center", gap: spacing(theme, "sm") }}>
        <button
          id={id}
          type="button"
          role="switch"
          aria-checked={on}
          {...invalid(id, props.error)}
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
            className="viewdat-std-knob"
            style={{
              position: "absolute",
              top: 2,
              left: on ? 22 : 2,
              width: 20,
              height: 20,
              borderRadius: "50%",
              background: "#ffffff",
            }}
          />
        </button>
        {props.label && (
          <label htmlFor={id} style={typography(theme, "body")}>
            {props.label}
          </label>
        )}
      </div>
      <Validation id={id} text={props.error} theme={theme} />
    </div>
  );
}
