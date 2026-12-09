# Contributing

Thanks for helping. Viewdat is a protocol with several implementations, so most changes touch more than one place: the spec, the conformance fixtures, and each client or SDK that has to agree.

## Ways to help

- **Report a bug.** Open an [issue](https://github.com/jayson-clark/viewdat/issues/new/choose) with a reproduction. A document, op batch, or request that misbehaves is ideal.
- **Propose a feature.** Open a feature request first for anything larger than a fix, especially protocol changes. Read [Design](../guide/design.md) beforehand: many requests (an expression, a binding syntax, a built-in component) are deliberately out of scope, and an app action, a catalog component, or a section often does the job instead.
- **Fix or improve docs.** Every page has an "Edit this page on GitHub" link.
- **Write an SDK** for another server language. See [Writing an SDK](new-sdk.md).
- **Report a vulnerability** privately, as described in [SECURITY.md](../../SECURITY.md). Don't open a public issue.

## Repository layout

| Path | What |
|---|---|
| `spec/` | The protocol: prose (normative), JSON Schemas, and conformance fixtures |
| `packages/` | TypeScript packages: protocol types, catalog, client core, React bindings, CLI, devtools, conformance runner, benchmarks |
| `sdks/typescript`, `sdks/python`, `sdks/rust` | Server SDKs |
| `examples/` | One catalog, the same server in TypeScript, Python, and Rust, and web and Expo clients |
| `docs/` | This site: guides and contributing pages (the spec pages are read from `spec/`) |
| `scripts/` | Spec checks, versioning, and the cross-SDK interop harness |

## Pull requests

- Keep a PR to one change. Describe the problem, not just the diff.
- Tests and docs go in the same PR.
- Any behavior that more than one implementation must agree on needs a conformance fixture. Every bug that reached a client or SDK should come with a fixture that would have caught it.
- User-visible changes get a line under "Unreleased" in [CHANGELOG.md](../../CHANGELOG.md). A required check enforces it; a maintainer adds the `no-changelog` label to a PR with nothing user-visible.
- PRs are squash-merged, so the PR title becomes the commit message on `main`.
- Dependencies stay on their newest versions; Renovate opens the updates.
- CI must be green, and the code owner reviews every PR.

Next: [set up your environment](development.md), then read [Testing](testing.md).

## License

By contributing, you agree that your contributions are licensed under the [MIT License](../../LICENSE).
