---
layout: home

hero:
  name: Viewdat
  text: Your server owns the views, the mutations, and the live updates
  tagline: Views load as UI, actions come back as precise changes, and live updates push the same way. No client API to design, no client cache to invalidate. Web and React Native render it all with native components that ship inside the app.
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: What is Viewdat?
      link: /guide/overview
    - theme: alt
      text: Read the spec
      link: /spec/protocol

features:
  - title: No client API to design
    details: View handlers return UI, event handlers return the ops that update it, and channels push ops to every subscriber. No endpoints to version for the app, no client cache, no invalidation logic.
  - title: Ship UI without shipping a binary
    details: Change layouts, copy, flows, experiments, and personalization from the server. The client is a renderer for the components you compiled in.
  - title: App Store friendly by construction
    details: The client never runs downloaded code. It resolves state references and applies ops, and every component and action it can run is compiled in.
  - title: Any backend language
    details: The protocol is plain JSON with a JSON Schema and conformance fixtures. Official SDKs for TypeScript, Python, and Rust emit byte-identical output.
  - title: Web and React Native, both first-class
    details: One catalog, a registry per platform, identical behavior. Adapters for React Router, Next.js, Expo Router, and React Navigation. Responsive layout through `$env` references, and server-chosen themes the app opts into.
  - title: Fast and production-shaped
    details: Every update after the first load is a minimal op batch. Channels scale across instances on Redis, args can be sealed against tampering, and the client prefetches, persists offline views, animates ops, and renders on the server.
---
