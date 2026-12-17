# Security

## Trust boundaries

```
 Server (trusted)  ── documents, ops ──▶  Client (trusts server, runs nothing it downloads)
 Server (trusted)  ◀── events, args, state ──  Client (UNTRUSTED input)
```

- **Server → client:** documents and ops come from your origin over TLS, and the client renders them. The client can't be made to run code, because the vocabulary is closed: components and actions come from the compiled registry, and values are inert data.
- **Client → server:** everything in an event request is user input, including `args` and `sectionId`, even though your server wrote them into the document. Anyone can POST `{ "event": "cart.remove", "args": { "sku": "SOMEONE-ELSES" } }`.

## Server rules

1. **Authorize every event** as if it were a public API endpoint. It is one. Check ownership (`carts.removeItem(ctx.user.id, sku)`, not `carts.removeItem(sku)`).
2. **Validate args and state** with schemas. SDKs reject events whose args fail their declared schema with `400`. Validation is strict: no type coercion.
3. **Authorize every channel subscription** (`app.channel(pattern, authorize)`). Published batches are expanded per subscriber with that subscriber's user, so put user-specific content behind a section reference whose `varies` includes `"user"`, never inline in the batch.
4. **Give users a stable identity**, normally `user.id`. It keeps one user's cached output from reaching another ([server guide](server.md#user-identity)).
5. **Don't put secrets in documents.** Anything in a document, including `state`, `meta`, and action args, is visible to the user.
6. **Run in production mode**, which is the default. Development mode sends exception text to clients ([server guide](server.md#development-and-production-mode)).

## CSRF

With cookie authentication, event POSTs need CSRF protection. Viewdat's defense:

- Clients send `Content-Type: application/json` and `Viewdat-Protocol` on every event request.
- SDKs reject such a request without `Viewdat-Protocol` (`400 missing_protocol`) or with another content type (`415`).

A plain HTML form can't set either, and a cross-origin script can't send a custom header without a CORS preflight. So this defense holds **only while your CORS policy doesn't allow arbitrary origins** (next section). If you can't guarantee that, use `SameSite=Lax` or `Strict` cookies, or bearer tokens instead of cookies.

There is no separate CSRF token.

## CORS

Serve the client from the same origin as the API when you can, and then you need no CORS. Otherwise turn on the SDK's [CORS helper](server.md#cors):

- It is off by default, and then no CORS headers are sent.
- It allows only the exact origins you list, never a wildcard.
- Cookies are allowed only with `credentials: true`, and only for those origins.

If you use your framework's middleware or a proxy instead, follow the same rules ([HTTP §9](../../spec/http.md#9-cross-origin-requests-cors)).

## Stream limits

Stream connections stay open for a long time, so the SDKs limit how many connections and channels one user and one process can hold. The defaults are in [deployment](deployment.md#limits). At most 16 `authorize` calls run at once for each request.

**A revoked session can keep its stream for up to an hour.** Users and channels are checked only when a stream opens. Someone you log out or remove from a channel can keep receiving updates until the connection reaches its age limit. Lower `maxConnectionAge` if an hour is too long. Events aren't affected, because `auth` runs on each one. When a user logs out in your app, call `client.refreshAll("logout")`, which reopens the stream with the new credentials at once.

## Sealed args

Some args must not be changed by users: a computed price, a refund amount, a target account. [Seal them](server.md#sealed-args), and the handler runs only with the args the server wrote.

- **A seal proves** that the server chose these args, for this event, on this view's path ([protocol §7.3.1](../../spec/protocol.md#731-sealed-args)).
- **It doesn't prove who the user is or when it was made.** Any user who holds a sealed action can send it, as often as they like. The handler still authorizes the user, and one that must not run twice deduplicates [retried events](server.md#retried-events) or checks the state of the order.
- **It isn't encrypted.** Anyone with the document can read the args, so never put a secret in them.
- **Keys** are at least 32 bytes of random text, such as the base64 of 32 random bytes. Keep them out of logs. [Rotate them](deployment.md#security) in two deploys.
- **Paths must match.** If a proxy rewrites paths, set `basePath` so the SDK sees the paths it sealed.

When you can, store the value on the server instead, send only its id, and check that it belongs to the user.

## Bots on public forms

Abuse protection is the app's job, and a stateless server can still make a bot's life harder without a token store. A form's submit button gets its timestamp from the server when it appears, sealed so it can't be changed:

```tsx
// the view: the button starts inert, and asks for its real action when it scrolls into view
<Stack id="contact.submit" onAppear={server("contact.arm", { once: true })}>
  <Button label="Send" disabled />
</Stack>

// "contact.arm": the button, with a sealed send that carries when it was issued
"contact.arm": () => [
  ops.replace("contact.submit",
    <Button id="contact.submit" label="Send"
      onPress={server("contact.send", { args: { issuedAt: Date.now() }, seal: true, send: ["contact.email", "contact.message"] })} />),
],

// "contact.send": registered sealed, on the same view as "contact.arm" (the seal binds the view's path);
// reject what comes too fast (a script) or too late (a copied action)
"contact.send": event({
  sealed: true,
  args: z.object({ issuedAt: z.number() }),
  handler: async (ctx, { issuedAt }) => {
    const age = Date.now() - issuedAt;
    if (age < 3_000 || age > 60 * 60_000) throw new ViewdatError("contact.refused", { status: 429 });
    ...
  },
}),
```

- **The time comes from `appear`**, not the page: a page rendered at publish time or served from a cache would carry the publish time.
- **A seal can be replayed** within its window, so keep a rate limit per address (at your proxy, or in the handler).
- Add a CAPTCHA as an app action when a form is attacked in earnest: the client runs it, and its token goes in `send` as state for the handler to verify.

## Client rules

1. **`openUrl`** (the only way to leave the app: `navigate` is in-app only) goes through a URL allowlist ([protocol §7.5](../../spec/protocol.md#75-url-allowlist)). `createClient({ allowUrls })` sets it. The default allows `https:`, `mailto:`, and `tel:`, plus `http:` to `localhost` in development. A blocked URL does nothing and reports a `url_blocked` diagnostic, so a `javascript:` or `data:` URL from a compromised or buggy server can't run.
2. **Limits** (depth, node count, payload size) are enforced. See [protocol §11](../../spec/protocol.md#11-limits-recommended-defaults).
3. **Component implementations** must treat props as untrusted text. Never pass a prop to `dangerouslySetInnerHTML` or an equivalent unless the catalog explicitly declares rich content and the component sanitizes it.
4. **App actions** validate their params against the catalog schema before the handler runs in development builds. In production this is off by default for performance, since the server is trusted and its output is version-checked. Turn it on (`validate: "always"`) for actions that touch money, permissions, or the file system, and keep handlers defensive about types.

## Reporting a vulnerability

See [SECURITY.md](../../SECURITY.md).
