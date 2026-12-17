import type { A11yProps } from "@viewdat/react";

/** The `aria-*` attributes and `role` that `a11yProps` returns. */
export interface WebA11yAttributes {
  "aria-label"?: string;
  "aria-description"?: string;
  "aria-hidden"?: boolean;
  role?: string;
  "aria-level"?: number;
}

/** Options for `a11yProps`. */
export interface A11yOptions {
  /**
   * The heading level (1–6) for `a11yRole: "header"`, sent as `aria-level`. Default: none, so
   * `role="heading"` gets the ARIA default (2). Prefer rendering a real `<h1>`–`<h6>` where the level is known.
   */
  headingLevel?: number;
}

/** Catalog `a11yRole` token → ARIA role (`null`: no role). Unlisted values pass through. */
const WEB_ROLES: Record<string, string | null> = {
  header: "heading",
  image: "img",
  text: null, // plain text has no ARIA role
  adjustable: "slider",
  imagebutton: "button",
  keyboardkey: "button",
  togglebutton: "button",
  dropdownlist: "combobox",
  summary: "region", // only when labelled: an unnamed region is not a landmark
  none: "none",
};

/**
 * Maps a11yLabel/a11yHint/a11yRole/a11yHidden to `aria-*` attributes and `role`. Spread the result onto the
 * element. A `header` role gets `aria-level` only from `options.headingLevel`.
 */
export function a11yProps(props: A11yProps, options: A11yOptions = {}): WebA11yAttributes {
  const out: WebA11yAttributes = {};
  if (props.a11yLabel !== undefined) out["aria-label"] = props.a11yLabel;
  if (props.a11yHint !== undefined) out["aria-description"] = props.a11yHint;
  if (props.a11yRole !== undefined) {
    let role = Object.hasOwn(WEB_ROLES, props.a11yRole) ? WEB_ROLES[props.a11yRole] : props.a11yRole;
    if (role === "region" && !props.a11yLabel) role = null;
    if (role) out.role = role;
    if (role === "heading" && options.headingLevel !== undefined) out["aria-level"] = options.headingLevel;
  }
  if (props.a11yHidden === true) out["aria-hidden"] = true;
  return out;
}
