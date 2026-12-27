# Security policy

## Supported versions

| Version | Supported |
|---|---|
| The latest 0.x release (release candidates included, until 0.1.0) | Yes |
| Older releases | No |

Security fixes go to the latest release. Fixes ship as a patch release of every package at once (npm, PyPI, and crates.io share one version).

## Reporting a vulnerability

**Please don't open a public issue.** Report it privately through [GitHub Security Advisories](https://github.com/jayson-clark/viewdat/security/advisories/new) ("Report a vulnerability" on the repository's Security tab).

Include what you can: the affected package and version, the impact, and a reproduction (a request, document, or op batch is ideal).

What to expect:

- An acknowledgement within **3 business days**.
- An assessment (accepted or not, and a severity) within **10 business days**.
- A fix or mitigation for accepted reports, normally within **30 days** for high or critical severity and 90 days otherwise. We'll agree on a disclosure date with you and credit you in the advisory unless you'd rather not be named.

## Scope

In scope: the protocol and spec, `@viewdat/*` npm packages, the `viewdat` Python and Rust SDKs, and the CLI. Examples are in scope only where their code is meant to be copied (for example CORS setup or shutdown handling); they are development servers, not production deployments.

Examples of what we want to hear about: a client running anything a server can't express with the catalog (code execution, URL schemes the allowlist should block), SDK responses leaking exception text in production mode, CSRF or authorization bypasses in event or stream endpoints, stream resource exhaustion despite the limits, and cache variants or ETags shared across users.

Out of scope: vulnerabilities in your own app's handlers, sections, or catalog components, and denial of service that needs more traffic than the documented limits allow. The [security guide](docs/guide/security.md) describes what the app is responsible for.
