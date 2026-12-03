# Writing an SDK

Any language that can produce JSON can serve Viewdat. A server SDK is a convenience over the [protocol](../../spec/protocol.md) and the [HTTP transport](../../spec/http.md), and the conformance fixtures tell you when it's right. The TypeScript, Python, and Rust SDKs are reference implementations; their tests show how each fixture kind is driven.

## Steps

1. **Builders and the encoder.** Pass `spec/conformance/fixtures/serialize`. Omit default-valued fields when encoding ([canonical encoding](../../spec/protocol.md#1-conventions)), so the fixtures match byte for byte.
2. **The HTTP contract** ([HTTP](../../spec/http.md)): routing, headers, envelopes, errors, compression, conditional loads, and `Viewdat-Idempotency-Key` single-flight dedupe. Pass `spec/conformance/fixtures/http`.
3. **Catalog-version validation** from `catalog.json`: `since` checks and fallbacks. Pass `spec/conformance/fixtures/encode`.
4. **Sections**: registration, global events, and expansion, including stamping `sectionId` on `server` actions and exposing `ctx.sectionId`. Pass `spec/conformance/fixtures/expand`.
5. **Args validation** and sealed args. Pass `spec/conformance/fixtures/args`.
6. **Optional:** progressive documents (`spec/conformance/fixtures/progressive`), channels with per-subscriber expansion (`spec/conformance/fixtures/stream`; the [channel backend](../guide/server.md#the-channel-backend) is the interface to port), the Redis backend ([streaming Appendix A](../../spec/streaming.md#appendix-a-redis-channel-backend)), and codegen templates for `viewdat gen --lang <yours>`.

## Interop

A tier may mix SDKs: a request tier in one language can publish to a stream tier in another through Redis. Add a small app for your SDK to the [interop harness](testing.md#cross-sdk-interop) to prove it.

## Getting it listed

Open an issue describing the SDK and its conformance results. SDKs maintained in this repository live in `sdks/<lang>/` and share the release version.
