import { z } from "zod";
import {
  action,
  component,
  defineCatalog,
  defineTheme,
  type ActionName,
  type ComponentName,
  token,
  type AcceptsChildren,
  type BindableProp,
  type EventName,
  type PropsOf,
  type SlotName,
} from "@viewdat/catalog";

const cat = defineCatalog({
  name: "t",
  version: 1,
  tokens: { space: ["sm", "md"], tone: { neutral: 1, danger: 1 } },
  components: {
    Box: component({ since: 1, props: z.object({ gap: token("space").optional(), tone: token("tone"), tones: z.array(token("tone")).optional() }) }),
    Text: component({ since: 1, props: z.object({ text: z.string() }) }),
    Button: component({ since: 1, props: z.object({ label: z.string() }), events: { press: 1 }, a11y: true }),
    Field: component({ since: 1, bindable: ["value"], props: z.object({ value: z.string(), hint: z.string().optional() }) }),
    List: component({ since: 1, children: true, slots: { header: 1 } }),
    Row: component({ children: true, events: ["press", "longPress"], slots: ["leading"] }),
  },
});
type C = typeof cat;
type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assert<_T extends true>(): void {}
assert<Eq<EventName<C, "Text">, never>>();
assert<Eq<EventName<C, "Row">, "press" | "longPress">>();
assert<Eq<SlotName<C, "Row">, "leading">>();
assert<Eq<EventName<C, "Button">, "press">>();
assert<Eq<SlotName<C, "Text">, never>>();
assert<Eq<SlotName<C, "List">, "header">>();
assert<Eq<AcceptsChildren<C, "Text">, false>>();
assert<Eq<AcceptsChildren<C, "List">, true>>();
assert<Eq<BindableProp<C, "Field">, "value">>();
type BP = PropsOf<C, "Button">;
assert<Eq<BP["a11yLabel"], string | undefined>>();
// @ts-expect-error Text has no a11y props
const _t: PropsOf<C, "Text">["a11yLabel"] = "x";
type BoxP = PropsOf<C, "Box">;
assert<Eq<BoxP["gap"], "sm" | "md" | undefined>>();
assert<Eq<BoxP["tone"], "neutral" | "danger">>();
assert<Eq<BoxP["tones"], ("neutral" | "danger")[] | undefined>>();
// @ts-expect-error gap is optional, tone is required
const _b: BoxP = { gap: "sm" };
defineTheme(cat, { space: { sm: 8, md: 12 }, tone: { danger: "red" } });
// @ts-expect-error unknown token value
defineTheme(cat, { space: { bogus: 1 } });
// @ts-expect-error unknown token group
defineTheme(cat, { notAGroup: { x: 1 } });
const tone: keyof typeof cat.tokens.tone = "danger";
void tone;

// Composition: included components and actions keep their names.
const stdCat = defineCatalog({
  name: "std",
  version: 2,
  tokens: { tone: ["neutral"] },
  components: { Stack: component({ children: true }), Text: component({ props: z.object({ tone: token("tone").optional() }) }) },
  actions: { "nav.go": action({}) },
});
const app = defineCatalog({
  name: "app",
  version: 5,
  tokens: { tone: ["neutral", "brand"] },
  include: [{ catalog: stdCat, adopted: { 2: 3 } }],
  components: { Hero: component({}) },
});
assert<Eq<ComponentName<typeof app>, "Hero" | "Stack" | "Text">>();
assert<Eq<ActionName<typeof app>, "nav.go">>();
assert<Eq<PropsOf<typeof app, "Text">["tone"], "neutral" | "brand" | undefined>>();
defineTheme(cat, { space: { sm: 8 } }, { serverOverridable: ["space", "fonts"] });
// @ts-expect-error not a token group
defineTheme(cat, { space: { sm: 8 } }, { serverOverridable: ["bogus"] });
defineTheme(cat, { space: { sm: 8 } }, { serverOverridable: ["space.sm"] });
// @ts-expect-error not a value of the group
defineTheme(cat, { space: { sm: 8 } }, { serverOverridable: ["space.huge"] });
defineTheme(cat, { space: { sm: 8 } }, { dark: { space: { md: 1 } }, serverOverridable: ["space"] });
// @ts-expect-error unknown dark value
defineTheme(cat, { space: { sm: 8 } }, { dark: { space: { bogus: 1 } } });
// @ts-expect-error unknown dark group
defineTheme(cat, { space: { sm: 8 } }, { dark: { notAGroup: { x: 1 } } });
