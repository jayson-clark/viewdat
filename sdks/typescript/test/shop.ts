import { z } from "zod";
import { action, component, defineCatalog, token } from "@viewdat/catalog";

/** A test catalog covering the components the conformance fixtures use. */
export const shop = defineCatalog({
  name: "shop",
  version: 15,
  tokens: {
    space: ["none", "xs", "sm", "md", "lg", "xl"],
    tone: { neutral: 1, primary: 1, danger: 1, info: 12 },
    textStyle: ["body", "title"],
    transition: { fade: 1, slide: 1, scale: 14 },
    a11yRole: ["button", "link", "header"],
  },
  components: {
    Stack: component({ since: 1, props: z.object({ gap: token("space").optional(), padding: token("space").optional() }), children: true }),
    Box: component({ since: 1, children: true }),
    Text: component({
      since: 1,
      props: z.object({
        text: z.string(),
        variant: token("textStyle").optional(),
        tone: token("tone").optional(),
        lines: z.number().int().positive().optional().meta({ since: 7 }),
      }),
    }),
    Button: component({
      since: 1,
      props: z.object({ label: z.string(), tone: token("tone").optional(), busy: z.boolean().optional().meta({ since: 6 }) }),
      events: { press: 1, longPress: 9 },
      a11y: true,
    }),
    TextField: component({
      since: 1,
      bindable: ["value"],
      props: z.object({ value: z.string(), placeholder: z.string().optional() }),
      events: { change: 1, submit: 1 },
    }),
    SearchField: component({ since: 3, bindable: ["value"], props: z.object({ value: z.string() }), events: { change: 3, submit: 3 } }),
    LikeButton: component({ since: 4, bindable: ["liked"], props: z.object({ liked: z.boolean() }), events: { press: 4 } }),
    Post: component({ since: 1, props: z.object({ title: z.string().optional() }) }),
    Badge: component({ since: 2, props: z.object({ count: z.number().int() }) }),
    List: component({
      since: 1,
      props: z.object({ gap: token("space").optional() }),
      children: true,
      slots: { header: 2, empty: 2, footer: 13 },
      events: { endReached: 4 },
    }),
    ListItem: component({ since: 1, props: z.object({ title: z.string(), subtitle: z.string().optional() }), children: true }),
    Carousel: component({ since: 15, props: z.object({ title: z.string().optional() }), children: true }),
  },
  actions: {
    "toast.show": action({ since: 2, params: z.object({ text: z.string(), tone: token("tone").optional() }) }),
    "haptics.impact": action({ since: 14, params: z.object({ style: z.enum(["light", "medium", "heavy"]) }) }),
  },
});
