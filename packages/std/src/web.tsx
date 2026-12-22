import { createRegistry, staticBehavior, type ViewdatRegistry } from "@viewdat/react-dom";
import type { Std } from "./catalog.js";
import type { PartProps, StdComponents } from "./components.js";
import { stdRuntime } from "./runtime.js";
import type { StdOptions } from "./types.js";
import { Button, Checkbox, DateField, Select, Switch, TextField } from "./web/fields.js";
import { Divider, Region, Scroll, Spacer, Stack } from "./web/layout.js";
import { Embed, Icon, Image, Video } from "./web/media.js";
import { RichText, Text } from "./web/text.js";

export type { StdComponentProps, StdComponents } from "./components.js";

/**
 * The implementations of the std components for the web (`@viewdat/react-dom`). Layout reads the `space`, `radius`, `surface`, `tone`,
 * `textStyle`, and `breakpoint` values of the nearest view's theme (the default `stdTheme` fills what an app theme lacks).
 */
export function stdComponents(options: StdOptions = {}): StdComponents {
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
    Icon: (p) => <Icon {...p} icons={icons} />,
    // biome-ignore lint/correctness/noComponentHookFactories: built once per registry, not per render.
    Embed: (p) => <Embed {...p} embeds={options.embeds} />,
    Region: staticBehavior(Region, { needsScript: true }), // its view loads in the browser
    Button: staticBehavior((p: PartProps<"Button">) => <Button {...p} icons={icons} />, press),
    TextField,
    Select,
    DateField,
    Checkbox,
    Switch,
  };
}

/** The std registry: `createRegistry(std, stdComponents(options))`. An app that includes `std` in its own catalog builds its registry from `stdComponents` and its own components instead. */
export function createStdRegistry(options: StdOptions = {}): ViewdatRegistry<Std> {
  return createRegistry(stdRuntime, stdComponents(options));
}
