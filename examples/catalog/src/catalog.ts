import { z } from "zod";
import { action, component, defineCatalog, token } from "@viewdat/catalog";
import { media, std } from "@viewdat/std";

/**
 * The example app's catalog: one contract shared by the web app, the Expo app, and the server.
 *
 * It is `@viewdat/std` (Stack, Text, Button, TextField, Divider, Image, ...) plus the app's own components.
 */
export const catalog = defineCatalog({
  name: "shop",
  version: 1,
  include: [{ catalog: std, adopted: { 1: 1 } }],
  tokens: {
    // A group std uses must list every value std defines, in the app's catalog too.
    space: ["none", "xs", "sm", "md", "lg", "xl"],
    radius: ["none", "sm", "md", "lg", "full"],
    tone: ["neutral", "muted", "primary", "success", "warning", "danger"],
    surface: ["base", "raised", "sunken", "border"],
    textStyle: ["display", "title", "heading", "subheading", "body", "label", "caption", "code"],
    breakpoint: ["sm", "md", "lg"],
    // The app's own group, used by Card and ProductCard.
    elevation: ["flat", "raised"],
  },
  components: {
    Screen: component({ props: z.object({ title: z.string().optional() }), children: true }),
    Card: component({
      props: z.object({ padding: token("space").optional(), elevation: token("elevation").optional() }),
      children: true,
      events: ["press"],
      a11y: true,
    }),
    List: component({
      props: z.object({ gap: token("space").optional() }),
      children: true,
      slots: ["header", "empty"],
      events: ["endReached"],
    }),
    ListItem: component({
      props: z.object({ title: z.string(), subtitle: z.string().optional(), trailing: z.string().optional() }),
      children: true,
      events: ["press", "appear"],
      a11y: true,
    }),
    Badge: component({ props: z.object({ count: z.number().int(), tone: token("tone").optional() }) }),
    Skeleton: component({ props: z.object({ lines: z.number().int().positive().optional() }), events: ["appear"] }),
    PagePlaceholder: component({ props: z.object({ estimatedHeight: z.number().nonnegative() }), events: ["appear"] }),
    /** Extends std: the registries build it from std's Stack, Image, and Text, so it follows the same theme. */
    ProductCard: component({
      props: z.object({
        name: z.string(),
        price: z.string(),
        image: media(),
        badge: z.string().optional(),
        elevation: token("elevation").optional(),
      }),
      events: ["press"],
      a11y: true,
    }),
  },
  actions: {
    "toast.show": action({ params: z.object({ text: z.string(), tone: token("tone").optional() }) }),
  },
});

export type ShopCatalog = typeof catalog;
