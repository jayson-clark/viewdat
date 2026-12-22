import type { ReactNode } from "react";
import type { ComponentName } from "@viewdat/catalog";
import type { ViewdatComponentProps } from "@viewdat/react";
import type { defineStd, RawGroup } from "./catalog.js";

/** The std catalog with every group of raw values: what the components take, whichever std an app includes. */
type AnyStd = ReturnType<typeof defineStd<RawGroup>>;
type Given<N extends ComponentName<AnyStd>> = ViewdatComponentProps<AnyStd, N>;

/**
 * What a std component takes: its props, and the events, setters, and children it has. A registry passes them all; an
 * app's own component that is built from std's passes what it uses (`<Stack props={{ gap: "sm" }}>`).
 */
export type StdComponentProps<N extends ComponentName<AnyStd>> = Pick<Given<N>, "props"> &
  Partial<Pick<Given<N>, "bind" | "events" | "links">> & { children?: ReactNode };

/** The std components by name (`stdComponents()`), for `createRegistry` and for an app's own components to build on. */
export type StdComponents = { readonly [N in ComponentName<AnyStd>]: (p: StdComponentProps<N>) => ReactNode };

/** The same as the implementations read it: props by name, of any type, as the layout code shared by web and native does. */
export type PartProps<N extends ComponentName<AnyStd>> = Omit<StdComponentProps<N>, "props"> & { props: Record<string, any> };
