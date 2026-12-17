import type { z } from "zod";
import type { Catalog, ComponentDef, TokenSchema } from "./define.js";

/** Type-level views of a catalog, used by typed registries (client) and builders (server). */

export type ComponentsOf<Cat> = Cat extends Catalog<infer C, any, any> ? C : never;
/** The action definitions of a catalog type. */
export type ActionsOf<Cat> = Cat extends Catalog<any, infer A, any> ? A : never;
/** The component names of a catalog type. */
export type ComponentName<Cat> = keyof ComponentsOf<Cat> & string;
/** The app action names of a catalog type. */
export type ActionName<Cat> = keyof ActionsOf<Cat> & string;

type DefOf<Cat, N extends ComponentName<Cat>> = ComponentsOf<Cat>[N];

/** The standard accessibility props added by `a11y: true`. */
export interface A11yProps {
  a11yLabel?: string;
  a11yHint?: string;
  a11yRole?: string;
  a11yHidden?: boolean;
}

/** The values of token group G in a catalog, as a literal union. */
export type TokenValue<Cat, G extends string> =
  Cat extends Catalog<any, any, infer T> ? (G extends keyof T ? (T[G] extends readonly (infer V)[] ? V & string : keyof T[G] & string) : string) : string;

type Unwrap1<S> =
  S extends z.ZodOptional<infer I> ? Unwrap1<I> : S extends z.ZodNullable<infer I> ? Unwrap1<I> : S extends z.ZodDefault<infer I> ? Unwrap1<I> : S;

/** Input type of one field, with token-typed fields narrowed to the catalog's token values. */
type FieldInput<Cat, S, Input> =
  Unwrap1<S> extends TokenSchema<infer G>
    ? TokenValue<Cat, G> | Exclude<Input, string>
    : Unwrap1<S> extends z.ZodArray<infer E>
      ? E extends TokenSchema<infer G>
        ? TokenValue<Cat, G>[] | Exclude<Input, unknown[]>
        : Input
      : Input;

/** z.input of a props object, with token values narrowed (homomorphic: keeps optional modifiers). */
type InputWithTokens<Cat, P extends z.ZodObject> = {
  [K in keyof z.input<P>]: K extends keyof P["shape"] ? FieldInput<Cat, P["shape"][K], z.input<P>[K]> : z.input<P>[K];
};

/** Props as the server writes them (defaults optional), including a11y props when enabled. */
export type PropsOf<Cat, N extends ComponentName<Cat>> =
  DefOf<Cat, N> extends ComponentDef<infer P, any, any, any, infer Y> ? InputWithTokens<Cat, P> & (Y extends true ? A11yProps : {}) : never;

/** The event names of component N. */
export type EventName<Cat, N extends ComponentName<Cat>> = DefOf<Cat, N> extends ComponentDef<any, infer E, any, any, any> ? keyof E & string : never;

/** The slot names of component N. */
export type SlotName<Cat, N extends ComponentName<Cat>> = DefOf<Cat, N> extends ComponentDef<any, any, infer S, any, any> ? keyof S & string : never;

/** `true` if component N takes children (any or restricted), else `false`. */
export type AcceptsChildren<Cat, N extends ComponentName<Cat>> =
  DefOf<Cat, N> extends ComponentDef<any, any, any, infer C, any> ? (C extends false ? false : true) : false;

/** Names of the bindable props of component N. */
export type BindableProp<Cat, N extends ComponentName<Cat>> = DefOf<Cat, N> extends ComponentDef<any, any, any, any, any, infer B> ? B : never;

/** Params of app action A as the server writes them (defaults optional), with token values narrowed. */
export type ParamsOf<Cat, A extends ActionName<Cat>> = ActionsOf<Cat>[A] extends { params: infer P extends z.ZodObject } ? InputWithTokens<Cat, P> : never;
