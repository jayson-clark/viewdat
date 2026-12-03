# Contributing to Viewdat

Thanks for helping. The contributing guide lives with the rest of the docs:

- [Overview](docs/contributing/index.md): ways to help, repository layout, and pull requests
- [Development setup](docs/contributing/development.md)
- [Testing](docs/contributing/testing.md): the suites, conformance, Redis, interop, and benchmarks
- [Changing the protocol](docs/contributing/protocol.md)
- [Writing an SDK](docs/contributing/new-sdk.md)
- [Documentation](docs/contributing/docs.md)
- [Releasing](docs/contributing/releasing.md)

The quick version:

```sh
pnpm install
pnpm build
pnpm spec:check && pnpm test && pnpm lint
```

Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md). By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
