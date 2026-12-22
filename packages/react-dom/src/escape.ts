const numeric = (c: string) => `&#${c.charCodeAt(0)};`;

/** Text inside an HTML element. */
export const escapeText = (s: string): string => s.replace(/[&<>]/g, numeric);

/** A value inside a double-quoted HTML attribute. */
export const escapeAttr = (s: string): string => s.replace(/[&"<>]/g, numeric);

/** JSON that is safe inside a `<script>` element: `<` (so `</script` and `<!--` can't occur) and the line separators U+2028/U+2029. */
export function escapeJsonForScript(json: string): string {
  return json.replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
