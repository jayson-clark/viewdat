# Releasing

Releases are cut by the maintainer. This page documents the process so that it is reviewable.

All packages share one version, kept in the root [`VERSION`](../../VERSION) file (the wire protocol is versioned separately): the npm packages (`@viewdat/*`), the Python SDK (`viewdat` on PyPI), and the Rust SDK (`viewdat` on crates.io).

```sh
pnpm version:bump 1.1.0      # writes VERSION, every package.json, pyproject.toml, Cargo.toml, and the lockfiles
pnpm version:check           # every location agrees (CI runs this)
```

To release:

1. Bump the version, and move the "Unreleased" notes in [`CHANGELOG.md`](../../CHANGELOG.md) to a `## [x.y.z] - YYYY-MM-DD` section.
2. Merge that to `main`.
3. Tag the merge commit and push the tag: `git tag vx.y.z && git push origin vx.y.z`.

The [release workflow](../../.github/workflows/release.yml) runs only on a `v*` tag. It checks that the tag matches `VERSION` and every package, that the tagged commit is on `main` and passed CI, that the changelog has the entry, and that the tests pass. Then three publish jobs wait for approval in their GitHub environments: npm (`pnpm publish -r`, trusted publishing with provenance), PyPI (`uv build`, trusted publishing), and crates.io (`cargo publish`). No npm or PyPI token is stored: the registries trust this repository's release workflow in its environment. A prerelease version (one with a hyphen, like `0.1.0-rc.1`) is published to npm's `next` dist-tag instead of `latest`, and its GitHub release is marked as a prerelease; pip and cargo skip prereleases unless asked for one. After all three succeed, it creates the GitHub release with the changelog section as notes. Nothing publishes without the owner pushing a tag and approving each environment.
