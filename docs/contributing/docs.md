# Documentation

The docs site is built with [VitePress](https://vitepress.dev) from Markdown that lives in the repository:

| Site section | Source |
|---|---|
| Guide | `docs/guide/*.md` |
| Spec | `spec/*.md` and `spec/conformance/README.md` |
| Contributing | `docs/contributing/*.md` |
| Changelog | `CHANGELOG.md` |

The spec pages are read in place, next to their schemas and fixtures. The configuration is in [`docs/.vitepress/config.ts`](../../docs/.vitepress/config.ts).

```sh
pnpm docs:dev         # live preview
pnpm docs:build       # what CI and the Pages deploy run; fails on dead links
```

## Writing

- **Write links for GitHub.** Use relative links to the Markdown file (`../../spec/protocol.md#8-versioning`). The site turns links to pages into site routes, and links to anything else in the repository (a schema, a fixture, a package README, source code) into links to the file on GitHub, so every page reads correctly in both places.
- **Headings are anchors.** Heading ids follow GitHub's rules on the site too, so renaming a heading breaks links to it. Search for the old anchor before renaming.
- **Document what exists.** The docs describe the current release. Don't describe unbuilt features.
- **The spec is normative**, and uses MUST, SHOULD, and MAY. Guides explain and show; when a guide and the spec disagree, the spec wins and the guide is a bug.
- New pages need an entry in the sidebar in `config.ts`.
