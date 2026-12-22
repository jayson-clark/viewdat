import { createRegistry, type ViewdatRegistry } from "@viewdat/react-native";
import type { Std } from "./catalog.js";
import type { StdComponents } from "./components.js";
import { stdRuntime } from "./runtime.js";
import type { StdOptions } from "./types.js";
import { Button, Checkbox, DateField, Select, Switch, TextField } from "./native/fields.js";
import { Divider, Region, Scroll, Spacer, Stack } from "./native/layout.js";
import { Embed, Icon, Image, Video } from "./native/media.js";
import { RichText, Text } from "./native/text.js";

export type { StdComponentProps, StdComponents } from "./components.js";

/**
 * The implementations of the std components for React Native (`@viewdat/react-native`). Layout reads the `space`, `radius`, `surface`, `tone`,
 * `textStyle`, and `breakpoint` values of the nearest view's theme (the default `stdTheme` fills what an app theme lacks);
 * breakpoint maps resolve from the window width.
 */
export function stdComponents(options: StdOptions = {}): StdComponents {
  const icons = options.icons ?? {};
  return {
    Stack,
    Scroll,
    Spacer,
    Divider,
    Text,
    RichText,
    Image,
    Video,
    // biome-ignore lint/correctness/noComponentHookFactories: built once per registry, not per render.
    Icon: (p) => <Icon {...p} icons={icons} />,
    // biome-ignore lint/correctness/noComponentHookFactories: built once per registry, not per render.
    Embed: (p) => <Embed {...p} embeds={options.embeds} />,
    Region,
    // biome-ignore lint/correctness/noComponentHookFactories: built once per registry, not per render.
    Button: (p) => <Button {...p} icons={icons} />,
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
