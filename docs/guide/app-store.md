# App Store Compliance

*This is engineering guidance, not legal advice. Apple's guidelines change, so read the current [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/) and your Developer Program License Agreement.*

## The concern

App Review Guideline 2.5.2 says apps may not download or execute code that introduces or changes features or functionality. Apps are expected to be reviewable: what Apple reviews is what users get.

## Why Viewdat's architecture fits

| Property | How Viewdat guarantees it |
|---|---|
| **No downloaded code** | Documents and ops are inert JSON. The client has no `eval`, no expression evaluator, no template engine, and no script runtime. The only reference type is a key lookup with optional equality and negation. |
| **All capabilities are in the binary** | Every component (registry) and every client action (built-ins and app actions) is compiled into the reviewed build. The server can only combine what's already there. |
| **Closed vocabulary** | Unknown component types render a fallback or nothing. Unknown actions do nothing. The server can't add capabilities. |
| **Logic runs on your server** | Decisions (validation, pricing, flows) happen server-side, like any API-backed app. |

In practice, Viewdat is the same model as an app that renders server-provided content (a news app, a store, a social feed), with a richer layout vocabulary. Large production apps have used server-driven UI this way for years.

## What can still get you in trouble

Architecture doesn't protect you from **intent**. Avoid:

- **Hiding features from review**, e.g. serving different views to reviewers, or enabling functionality after approval that wasn't present or disclosed at review time.
- **Changing the app's primary purpose** through the server.
- **Getting around platform policies** such as in-app purchase rules, by server-switching payment flows.
- **Building a general-purpose runtime** inside your catalog, e.g. a `Script` component or an app action that evaluates expressions. That would reintroduce exactly what the protocol leaves out.

## Practical guidance

- Use the server for **content, layout, flows, experiments, personalization, and copy**. Ship new **capabilities** (new components and actions) through app updates, which is what catalog versioning is designed around.
- Make features you plan to enable server-side present and functional in the reviewed build.
- Keep your catalog free of components or actions that accept code, markup languages, or arbitrary URLs to load in web views without an allowlist.
