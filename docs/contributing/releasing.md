# Releasing

Releases are cut by the maintainer. This page documents the process so that it is reviewable.

All packages share one version, kept in the root [`VERSION`](../../VERSION) file (the wire protocol is versioned separately): the npm packages (`@viewdat/*`), the Python SDK (`viewdat` on PyPI), and the Rust SDK (`viewdat` on crates.io).

```sh
pnpm version:bump 1.1.0      # writes VERSION, every package.json, pyproject.toml, Cargo.toml, and the lockfiles
pnpm version:check           # every location agrees (CI runs this)
```

To release, open a release PR from an up-to-date `main`:

```sh
pnpm release:prepare 1.1.0   # branch release/v1.1.0: bumps every version, moves "Unreleased" to a dated section, opens the PR
```

The PR's `Changelog` check confirms that `VERSION` was bumped, that `CHANGELOG.md` has a dated, non-empty `## [1.1.0] - YYYY-MM-DD` section with its compare link, and that "Unreleased" is empty. Edit the notes on the branch if they need it, then squash-merge.

When CI passes on the merge commit, the [cut-release workflow](../../.github/workflows/cut-release.yml) sees that the commit changed `VERSION`, tags it `v1.1.0`, and dispatches the [release workflow](../../.github/workflows/release.yml) on that tag. (Pushing a `v*` tag by hand also starts it, as a fallback.)

The release workflow runs only on a `v*` tag. It checks that the tag matches `VERSION` and every package, that the tagged commit is on `main` and passed CI, that the changelog has the entry, and that the tests pass. Then jobs with no access to a registry build the npm tarballs (`pnpm pack`), the Python package (`uv build`, with a fixed uv and the hashed build dependencies in [`build-constraints.txt`](../../sdks/python/build-constraints.txt)), and the packaged crate (`cargo package`), and three publish jobs wait for approval in their GitHub environments: npm (`npm publish` of each tarball, trusted publishing with provenance), PyPI (trusted publishing), and crates.io (`cargo publish`). The publish jobs run nothing from the repository or its dependencies: they only upload. npm packages go in dependency order, and a rerun skips whatever is already published or created. The built packages are kept for 30 days, so that is how long a failed publish can be re-run. No npm or PyPI token is stored: the registries trust this repository's release workflow in its environment. A prerelease version (one with a hyphen, like `0.1.0-rc.1`) is published to npm's `next` dist-tag instead of `latest`, and its GitHub release is marked as a prerelease; pip and cargo skip prereleases unless asked for one. After all three succeed, it creates the GitHub release with the changelog section as notes. Nothing publishes without the owner merging a release PR and approving each environment.

If a publish job fails, fix the cause and re-run the failed jobs of that release run.

If the release was tagged but no release run started (the dispatch failed), re-run the failed cut-release run: it dispatches again when the tag is on that commit and has neither a release run nor a GitHub release. Or start it by hand:

```sh
gh workflow run release.yml --ref v1.1.0
```

## Repository rules

`main` is protected by a ruleset: changes land only through pull requests, which are squash-merged (the PR title becomes the commit message), must be up to date with `main`, and need the `CI passed`, `Changelog`, and `Build the docs site` checks (use "Update branch", then auto-merge). `CI passed` covers every CI job except the dependency audit, so a new advisory doesn't block unrelated PRs; it does block a release, which needs the whole CI run to pass. No force pushes or deletion. Every PR other than a release PR adds a line under "Unreleased" in `CHANGELOG.md`, or carries the `no-changelog` label when nothing user-visible changed (Renovate updates are exempt); only a release PR may change `VERSION`.
