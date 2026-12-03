# Changing the protocol

The protocol is at version 1.0. (Package versions are separate: a package release doesn't change the protocol version.) Changes follow [protocol §8](../../spec/protocol.md#8-versioning): only additive, optional fields, ops, and actions, and clarifications that don't change existing behavior. Before proposing one, check whether an app action, a catalog component, or a section does the job without a protocol change ([Design](../guide/design.md)).

## Steps

1. **Change the prose first.** The prose in `spec/*.md` is normative. If prose and schema disagree, the prose wins and the schema is a bug.
2. **Update the schemas** in [`spec/schema`](../../spec/schema) to match.
3. **Add or change conformance fixtures** under `spec/conformance/fixtures/<kind>/`. Any behavior two implementations must agree on needs a fixture. The formats are in the [conformance suite](../../spec/conformance/README.md).
4. **Run `pnpm spec:check`.** It validates every fixture against its schema, every protocol payload against the protocol schema, and every SDK oracle against the canonical encoding.
5. **Make every implementation pass:** the TypeScript client core, and the TypeScript, Python, and Rust SDKs.
6. **Update the guides** that describe the behavior, and add a CHANGELOG line.

## What counts as additive

- A new optional field whose absence means the old behavior.
- A new op, action, or diagnostic code that older clients can ignore or that servers only send to clients that declare support.
- A clarification of an ambiguity, with a fixture, where every implementation already behaves the same way.

Renaming, removing, or changing the meaning of anything a 1.0 client or server relies on is a breaking change, and needs a new major protocol version.

## Catalog changes

Catalogs are versioned by the app, not the protocol. `viewdat compat old.json new.json` fails on a breaking catalog change ([catalogs](../guide/catalogs.md#versioning-and-compatibility)), and the `catalog-compat` fixtures define what "breaking" means.
