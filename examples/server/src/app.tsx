import { z } from "zod";
import { catalog } from "@example/catalog";
import { back, components, createApp, defer, env, event, navigate, ops, refresh, server, state, feedWindow } from "@viewdat/server";
import { FEED_PAGES, PROMOS, cartOf, page, post, productImage, products, userData, type Post } from "./data.js";

// The std components (Stack, Text, Button, ...) and the app's own (Screen, Card, ProductCard, ...) come from one catalog.
const {
  Screen,
  Stack,
  Card,
  Text,
  RichText,
  Button,
  TextField,
  Select,
  DateField,
  Checkbox,
  Switch,
  Image,
  Video,
  Embed,
  Region,
  List,
  ListItem,
  Divider,
  Badge,
  Skeleton,
  PagePlaceholder,
  ProductCard,
  action,
} = components(catalog);

/** The brand theme (protocol §15) every view names. The id is immutable: a changed theme gets a new id (`shop@2`). */
const THEME = "shop@1";

/**
 * The browser origins allowed to call this server with credentials (the web example runs on another port).
 * `Viewdat-Protocol` is the CSRF defense and holds only while CORS is strict, so list exact origins, never `*`.
 * `VIEWDAT_DEV_ORIGINS` is a comma-separated list.
 */
const origins = (process.env.VIEWDAT_DEV_ORIGINS ?? "http://localhost:5173,http://localhost:5174,http://localhost:5175")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

export const app = createApp({
  catalog,
  // Demo auth: "Authorization: Bearer <user>", defaulting to one shared demo user.
  auth: (req) => ({ id: req.headers.get("authorization")?.replace(/^Bearer\s+/, "") || "demo" }),
  cors: { origins, credentials: true },
});

const shopTheme = {
  tokens: {
    tone: { primary: { color: "#7c3aed", onColor: "#ffffff", subtle: "#ede9fe" } },
    radius: { md: 12, lg: 20 },
  },
  dark: { tone: { primary: { color: "#a78bfa", onColor: "#1e1b4b", subtle: "#4c1d95" } } },
};

// `GET /_viewdat/themes/{id}`: public and cached forever, so it answers from the id alone. The clients decide what
// may be overridden (tone, radius, fonts); a tone value has the shape std's components read.
app.themes((_ctx, id) => (id === THEME ? shopTheme : null));

// Locale-aware formatting happens on the server, for the client's locale.
// The locale comes from a request header, so it is validated (an invalid tag falls back to en-US)
// and canonicalized. Formatters are cached per locale, since constructing an Intl.NumberFormat
// costs ~50x more than using one, and the cache is capped so odd tags can't grow it without bound.
const formatters = new Map<string, Intl.NumberFormat>();
const MAX_FORMATTERS = 100;
const formatter = (locale: string | undefined) => {
  let tag = "en-US";
  try {
    tag = Intl.getCanonicalLocales(locale ?? "en-US")[0] ?? "en-US";
  } catch {
    /* RangeError: not a valid language tag */
  }
  let f = formatters.get(tag);
  if (!f) {
    f = new Intl.NumberFormat(tag, { style: "currency", currency: "USD" });
    if (formatters.size < MAX_FORMATTERS) formatters.set(tag, f);
  }
  return f;
};
const money = (cents: number, locale: string | undefined) => formatter(locale).format(cents / 100);

// ── Home ────────────────────────────────────────────────────────────────────

/** Stands in for a slow recommendation service. */
const recommend = async (signal: AbortSignal) => {
  await new Promise((resolve, reject) => {
    const t = setTimeout(resolve, 600);
    signal.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });
  return ["mug", "socks"];
};

app.view("/", {
  varies: ["locale", "catalog"],
  render: (ctx) => ({
    root: (
      <Screen id="root" title="Viewdat shop">
        <Stack gap="md" padding="lg">
          <Text text="Viewdat example" textStyle="display" heading={1} />
          <Text text="Every view here is described by the server and rendered with native components." tone="muted" />
          {/* From md up the page is two columns; the aside is hidden below md by the client's own breakpoint ($env). */}
          <Stack id="home-layout" direction={{ base: "column", md: "row" }} gap="lg">
            <Stack id="home-main" gap="md" width="fill">
              <List id="menu">
                <ListItem id="go-cart" title="Cart" subtitle="Ops, concurrency keys, pending state" onPress={navigate("/cart")} />
                <ListItem id="go-signup" title="Sign up" subtitle="Server-side form validation" onPress={navigate("/signup")} />
                <ListItem id="go-feed" title="Feed" subtitle="Infinite scroll with server windowing" onPress={navigate("/feed")} />
                <ListItem id="go-std" title="std components" subtitle="Layers, video, embeds, pickers: every std feature" onPress={navigate("/std")} />
              </List>
              <Text text="Featured" textStyle="heading" heading={2} />
              <Stack id="featured" direction="row" wrap gap="md">
                {products.slice(0, 2).map((p) => (
                  <ProductCard
                    id={`featured-${p.sku}`}
                    name={p.name}
                    price={money(p.price, ctx.client.locale)}
                    image={productImage(p)}
                    badge={p.sku === "tee" ? "New" : undefined}
                    elevation="raised"
                    a11yLabel={`${p.name}, ${money(p.price, ctx.client.locale)}`}
                    onPress={navigate(`/product/${p.sku}`)}
                  />
                ))}
              </Stack>
              {/* Progressive document: the menu shows at once, recommendations stream in when ready. */}
              {defer(
                "recs",
                <Skeleton lines={2} />,
                async ({ signal }) => {
                  const skus = await recommend(signal);
                  return (
                    <Card padding="md">
                      <Stack gap="xs">
                        <Text text="Recommended for you" textStyle="heading" heading={2} />
                        {products
                          .filter((p) => skus.includes(p.sku))
                          .map((p) => (
                            <Text text={`${p.name} · ${money(p.price, ctx.client.locale)}`} />
                          ))}
                      </Stack>
                    </Card>
                  );
                },
                { fallback: <Text text="Recommendations are unavailable right now." tone="muted" /> },
              )}
            </Stack>
            <Stack id="home-aside" gap="sm" width={{ base: "fill", md: { fixed: 220 } }} visible={env("breakpoint", { min: "md" })}>
              <Card padding="md">
                <Stack gap="xs">
                  <Text text="Why server-driven?" textStyle="label" />
                  <Text text="Copy, layout, and promos change without an app release." tone="muted" textStyle="caption" />
                </Stack>
              </Card>
            </Stack>
          </Stack>
        </Stack>
      </Screen>
    ),
    theme: THEME,
    meta: {
      title: "Viewdat shop",
      head: {
        description: "A server-driven shop: every screen is a document the server describes.",
        openGraph: { title: "Viewdat shop", description: "A server-driven shop.", type: "website" },
      },
    },
  }),
});

// ── Region: a view the clients embed in a screen of their own ─────────────────
// A promo that shows until the user applies a code, then answers 204 (an empty view): the client renders nothing.

app.view("/regions/promo", {
  varies: ["catalog", "user"],
  render: (ctx) =>
    userData(ctx.user.id).promo
      ? null
      : {
          root: (
            <Card id="promo" padding="md" elevation="raised">
              <Stack gap="xs">
                <Text text="Today only" textStyle="label" tone="primary" />
                <Text text="Use code SAVE10 for 10% off your cart." />
                <Button label="See your cart" variant="outline" onPress={navigate("/cart")} />
              </Stack>
            </Card>
          ),
          theme: THEME,
        },
});

// ── Product ──────────────────────────────────────────────────────────────────

app.view("/product/:sku", {
  varies: ["locale", "catalog"],
  render: (ctx, { sku }) => {
    const p = products.find((x) => x.sku === sku);
    if (!p) return undefined; // a missing product is a 404
    const price = money(p.price, ctx.client.locale);
    return {
      root: (
        <Screen id="root" title={p.name}>
          <Stack gap="md" padding="lg">
            <Image id="product-image" media={productImage(p)} aspect={1.6} radius="lg" />
            <Text text={p.name} textStyle="title" heading={1} />
            <Text text={price} textStyle="heading" tone="primary" />
            <Text text={p.blurb} tone="muted" />
            <Button label="Go to cart" onPress={navigate("/cart")} />
          </Stack>
        </Screen>
      ),
      theme: THEME,
      meta: {
        title: p.name,
        head: {
          description: p.blurb,
          openGraph: { title: p.name, description: `${p.blurb} ${price}`, type: "product" },
        },
      },
    };
  },
});

// ── Cart: sections own stable ids; events return targeted ops ────────────────

type Cart = ReturnType<typeof cartOf>;

const CartItems = (cart: Cart, locale: string | undefined) => (
  <List id="cart-items" gap="sm" slots={{ empty: <Text text="Your cart is empty." tone="muted" /> }}>
    {cart.items.map((item) => (
      <ListItem id={`item-${item.sku}`} title={item.name} subtitle={money(item.price, locale)}>
        <Button
          label="Remove"
          tone="danger"
          variant="outline"
          busy={state(`removing-${item.sku}`)}
          a11yLabel={`Remove ${item.name}`}
          onPress={server("cart.remove", {
            args: { sku: item.sku },
            pending: `removing-${item.sku}`,
            concurrency: "drop",
            concurrencyKey: `remove-${item.sku}`,
            onError: action("toast.show", { text: "Couldn't remove that item", tone: "danger" }),
          })}
        />
      </ListItem>
    ))}
  </List>
);

const CartTotal = (cart: Cart, locale: string | undefined) => (
  <Card id="cart-total" padding="md">
    <Stack gap="xs">
      <Text text={`Subtotal ${money(cart.subtotal, locale)}`} />
      {cart.discount > 0 && <Text text={`Promo ${cart.promo}: −${money(cart.discount, locale)}`} tone="success" />}
      <Text text={`Total ${money(cart.total, locale)}`} textStyle="subheading" />
    </Stack>
  </Card>
);

const CartBadge = (cart: Cart) => <Badge id="cart-badge" count={cart.items.length} tone={cart.items.length ? "primary" : "neutral"} />;

// ── Live cart: every tab and device of a user sees cart changes ─────────────
// Events publish section references, not rendered nodes: each subscriber's stream
// connection renders them in that subscriber's locale and catalog version.

const cartChannel = (user: string) => `cart/${user}`;
app.channel("cart/:user", (ctx, { user }) => ctx.user.id === user);

const CartParams = z.object({ user: z.string() });
app.section("cart.items", { params: CartParams, varies: ["locale", "catalog"], render: (ctx, { user }) => CartItems(cartOf(user), ctx.client.locale) });
app.section("cart.total", { params: CartParams, varies: ["locale", "catalog"], render: (ctx, { user }) => CartTotal(cartOf(user), ctx.client.locale) });
app.section("cart.badge", {
  params: CartParams,
  varies: ["catalog"],
  render: (_ctx, { user }) => CartBadge(cartOf(user)),
});

/**
 * Tells the user's other tabs and devices that the cart changed. A failed publish is logged, not
 * thrown: the change itself succeeded, and other devices catch up on their next load.
 */
const publishCart = async (user: string) => {
  try {
    await app.publish(cartChannel(user), [
      ops.replace({ section: "cart.items", params: { user }, id: "cart-items" }),
      ops.replace({ section: "cart.total", params: { user }, id: "cart-total" }),
      ops.replace({ section: "cart.badge", params: { user }, id: "cart-badge" }),
    ]);
  } catch (e) {
    console.error(`publishing cart/${user} failed`, e);
  }
};

app.view("/cart", {
  render: (ctx) => {
    const cart = cartOf(ctx.user.id);
    const locale = ctx.client.locale;
    return {
      root: (
        <Screen id="root" title="Cart">
          <Stack gap="md" padding="lg">
            <Stack direction="row" gap="sm" align="center">
              <Text text="Your cart" textStyle="title" heading={1} />
              {CartBadge(cart)}
            </Stack>
            {CartItems(cart, locale)}
            <Divider />
            <TextField
              value={state("promo")}
              label="Promo code"
              placeholder="Try SAVE10"
              error={state("promoError")}
              onSubmit={server("cart.applyPromo", { send: ["promo"], pending: "applying", concurrency: "drop" })}
            />
            <Button
              label="Apply promo"
              busy={state("applying")}
              onPress={server("cart.applyPromo", { send: ["promo"], pending: "applying", concurrency: "drop" })}
            />
            {CartTotal(cart, locale)}
            <Button label="Size guide" variant="outline" onPress={navigate("/size-guide", { presentation: "sheet" })} />
            <Button label="Reset demo cart" tone="muted" variant="text" onPress={server("cart.reset")} />
          </Stack>
        </Screen>
      ),
      state: { promo: "", promoError: "", applying: false },
      channels: [cartChannel(ctx.user.id)],
      theme: THEME,
      meta: { title: "Cart", head: { description: "Review your cart and apply a promo code.", robots: "noindex" } },
    };
  },
  events: {
    "cart.remove": event({
      args: z.object({ sku: z.string() }),
      handler: async (ctx, { sku }) => {
        const u = userData(ctx.user.id);
        u.cart = u.cart.filter((s) => s !== sku);
        const cart = cartOf(ctx.user.id);
        await publishCart(ctx.user.id);
        return [
          // The row may already be gone (removed on another device), so don't force a refresh.
          cart.items.length ? ops.remove(`item-${sku}`, { ifExists: true, animate: true }) : ops.replace(CartItems(cart, ctx.client.locale)),
          ops.replace(CartTotal(cart, ctx.client.locale)),
          ops.replace(CartBadge(cart)),
          action("toast.show", { text: "Removed" }),
        ];
      },
    }),

    "cart.applyPromo": event({
      state: z.object({ promo: z.string() }),
      handler: async (ctx) => {
        const code = ctx.state.promo.trim().toUpperCase();
        if (!PROMOS[code]) return [ops.setState({ promoError: code ? `"${code}" isn't a valid code` : "Enter a code" })];
        userData(ctx.user.id).promo = code;
        await publishCart(ctx.user.id);
        return [
          ops.setState({ promo: "", promoError: "" }),
          ops.replace(CartTotal(cartOf(ctx.user.id), ctx.client.locale)),
          action("toast.show", { text: "Promo applied", tone: "success" }),
        ];
      },
    }),

    "cart.reset": async (ctx) => {
      const u = userData(ctx.user.id);
      u.cart = ["tee", "mug", "socks"];
      u.promo = null;
      await publishCart(ctx.user.id);
      return [refresh()];
    },
  },
});

app.view("/size-guide", () => ({
  root: (
    <Screen id="root" title="Size guide">
      <Stack gap="sm" padding="lg">
        <Text text="Size guide" textStyle="title" heading={1} />
        {["S — 34-36", "M — 38-40", "L — 42-44", "XL — 46-48"].map((row) => (
          <Text text={row} />
        ))}
        <Button label="Done" onPress={back()} />
      </Stack>
    </Screen>
  ),
  theme: THEME,
}));

// ── std Region: a page loads another view of this server in its own request ──

/** What a Region shows (on /region and /std): a view of its own, with its own event. The count lives in this process, for the demo only. */
let presses = 0;
const Presses = () => (
  <Stack id="root" direction="row" gap="md" align="center">
    <Text id="presses-count" text={`Pressed ${presses} times`} />
    <Button id="presses-add" label="Press" onPress={server("presses.add")} />
  </Stack>
);

app.view("/regions/presses", {
  render: () => ({ root: Presses(), meta: { head: { robots: "noindex" } } }),
  events: {
    "presses.add": event({
      handler: () => {
        presses++;
        return [ops.replace(Presses())];
      },
    }),
  },
});

app.view("/region", () => ({
  root: (
    <Screen id="root" title="Region">
      <Stack gap="md" padding="lg">
        <Text text="Region" textStyle="title" heading={1} />
        <Text text="The counter below is another view of this server, loaded in its own request. Its button sends its event to that view." />
        <Region id="presses" path="/regions/presses" minHeight={44} />
      </Stack>
    </Screen>
  ),
  theme: THEME,
}));

// ── Sign-up form: validation rules live only on the server ──────────────────

app.view("/signup", {
  render: () => ({
    root: (
      <Screen id="root" title="Sign up">
        <Stack gap="md" padding="lg">
          <Text text="Create an account" textStyle="title" heading={1} />
          <TextField value={state("email")} label="Email" placeholder="you@example.com" error={state("emailError")} />
          <TextField value={state("password")} label="Password" secure error={state("passwordError")} />
          <Button
            id="signup"
            label="Create account"
            busy={state("submitting")}
            onPress={server("auth.signup", { send: ["email", "password"], pending: "submitting", concurrency: "drop" })}
          />
        </Stack>
      </Screen>
    ),
    state: { email: "", password: "", emailError: "", passwordError: "", submitting: false },
    theme: THEME,
  }),
  events: {
    "auth.signup": event({
      state: z.object({ email: z.string(), password: z.string() }),
      handler: (ctx) => {
        const { email, password } = ctx.state;
        const u = userData(ctx.user.id);
        const emailError = !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
          ? "Enter a valid email"
          : u.accounts.has(email.toLowerCase())
            ? "That email is already registered"
            : "";
        const passwordError = password.length < 8 ? "Use at least 8 characters" : "";
        if (emailError || passwordError) return [ops.setState({ emailError, passwordError })];
        u.accounts.add(email.toLowerCase());
        return [navigate(`/welcome?email=${encodeURIComponent(email)}`, { replace: true })];
      },
    }),
  },
});

app.view("/welcome", (ctx) => ({
  root: (
    <Screen id="root" title="Welcome">
      <Stack gap="md" padding="lg">
        <Text text="Welcome!" textStyle="display" heading={1} />
        <Text text={`Signed up as ${ctx.query.get("email") ?? "you"}.`} />
        <Button label="Go shopping" onPress={navigate("/cart", { replace: true })} />
      </Stack>
    </Screen>
  ),
  theme: THEME,
}));

// ── Feed: infinite scroll, windowed to 5 live pages, likes bound to state ───────

const WINDOW = 5;

const likeLabel = (p: Post, liked: boolean) => `♥ ${p.likes + (liked ? 1 : 0)}`;

/** The like action for a post currently `liked`. Its preview shows the label the tap will produce (the opposite), and the response re-arms it for the new value. */
const likeAction = (p: Post, liked: boolean) =>
  server("post.setLike", {
    args: { id: p.id },
    send: [`liked-${p.id}`],
    concurrency: "latest",
    concurrencyKey: `like-${p.id}`,
    optimistic: [ops.update(`like-${p.id}`, { props: { label: likeLabel(p, !liked) } })],
  });

const PostRow = (p: Post, liked: boolean) => (
  <ListItem id={`post-${p.id}`} title={`@${p.author}`} subtitle={p.text}>
    {/* `checked` is bound to state, so the box flips at once; the optimistic preview updates the count in the same frame. */}
    <Checkbox
      id={`like-${p.id}`}
      label={likeLabel(p, liked)}
      checked={state(`liked-${p.id}`)}
      a11yLabel={`Like post ${p.id}`}
      onChange={likeAction(p, liked)}
    />
  </ListItem>
);

const Page = (n: number, likes: Set<number>) => (
  <Stack id={`page-${n}`} gap="sm">
    {page(n).map((p) => PostRow(p, likes.has(p.id)))}
  </Stack>
);

const Placeholder = (n: number) => (
  <PagePlaceholder id={`page-${n}`} estimatedHeight={1600} onAppear={server("feed.page", { args: { page: n }, once: true })} />
);

const more = (next: number) => (next < FEED_PAGES ? server("feed.more", { args: { page: next }, concurrency: "drop" }) : undefined);

/** Like labels read state, so the like buttons for every visible post live in state. */
const likeState = (pages: number[], likes: Set<number>) => Object.fromEntries(pages.flatMap((n) => page(n).map((p) => [`liked-${p.id}`, likes.has(p.id)])));

app.view("/feed", {
  render: (ctx) => {
    const likes = userData(ctx.user.id).likes;
    return {
      root: (
        <Screen id="root" title="Feed">
          <List id="feed" gap="md" onEndReached={more(1)} slots={{ header: <Text text="Feed" textStyle="title" heading={1} /> }}>
            {Page(0, likes)}
          </List>
        </Screen>
      ),
      state: likeState([0], likes),
      theme: THEME,
    };
  },
  events: {
    "feed.more": event({
      args: z.object({ page: z.number().int().min(0) }),
      handler: (ctx, { page: n }) => {
        const likes = userData(ctx.user.id).likes;
        return [
          ops.setState(likeState([n], likes)),
          // Insert the page, keep at most WINDOW real pages (the oldest becomes a placeholder), and point endReached at the next one.
          ...feedWindow({ list: "feed", page: n, node: Page(n, likes), maxPages: WINDOW, placeholder: Placeholder, next: more(n + 1) }),
        ];
      },
    }),

    "feed.page": event({
      args: z.object({ page: z.number().int().min(0) }),
      handler: (ctx, { page: n }) => {
        const likes = userData(ctx.user.id).likes;
        return [ops.setState(likeState([n], likes)), ops.replace(Page(n, likes), { ifExists: true })];
      },
    }),

    "post.setLike": event({
      args: z.object({ id: z.number().int().min(0) }),
      state: z.record(z.string(), z.boolean()),
      handler: (ctx, { id }) => {
        const liked = ctx.state[`liked-${id}`] === true;
        const likes = userData(ctx.user.id).likes;
        if (liked) likes.add(id);
        else likes.delete(id);
        const p = post(id);
        // The response confirms the state and the label, and re-arms the preview for the next tap.
        return [
          ops.setState({ [`liked-${id}`]: liked }),
          ops.update(`like-${id}`, { props: { label: likeLabel(p, liked) }, on: { change: likeAction(p, liked) } }),
        ];
      },
    }),
  },
});

// ── std: one view with every std feature, for checking them on each platform ──

/** A photo with sizes for the srcset and its real blurhash (picsum.photos serves any size of the same picture). */
const PHOTO = {
  src: "https://picsum.photos/id/1015/1200/800",
  width: 1200,
  height: 800,
  alt: "A river between steep wooded hills",
  focal: [0.5, 0.6] as [number, number],
  placeholder: { blurhash: "LuDwzS%JV@R.Y8NLkCs.xvR.S6ad" },
  sources: [600, 1200, 2400].map((w) => ({ width: w, src: `https://picsum.photos/id/1015/${w}/${(w * 2) / 3}` })),
};

/** Apple's HLS example (with subtitles in the stream), then an MP4 for browsers without HLS. */
const TOUR = {
  sources: [
    { src: "https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8", type: "application/x-mpegURL" },
    { src: "https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/360/Big_Buck_Bunny_360_10s_1MB.mp4", type: "video/mp4" },
  ],
  width: 1920,
  height: 1080,
  alt: "A sample video",
  poster: { ...PHOTO, alt: "" },
};

/** The map std's Embed shows; the registries allow `https://www.openstreetmap.org/export/embed.html`. */
const MAP = "https://www.openstreetmap.org/export/embed.html?bbox=-0.1300%2C51.5040%2C-0.1180%2C51.5100&layer=mapnik";

app.view("/std", {
  render: () => ({
    root: (
      <Screen id="root" title="std components">
        <Stack gap="lg" padding="lg">
          <Text text="std components" textStyle="title" heading={1} />

          {/* Inline runs: one Text with bold, struck-through, and linked words, keeping its own style, heading, and lines. */}
          <Text text="Inline text" textStyle="heading" heading={2} />
          <Text
            id="runs-title"
            textStyle="title"
            align="center"
            heading={3}
            text={[{ text: "A centered title with one " }, { text: "bold", marks: ["bold"] }, { text: " word" }]}
          />
          <Text
            id="runs-price"
            lines={1}
            text={[
              { text: "Now $30, " },
              { text: "was $40", marks: ["strike"] },
              { text: ". See the " },
              { text: "size guide", link: navigate("/size-guide") },
              { text: " or " },
              { text: "viewdat.dev", link: { do: "openUrl", url: "https://example.com/" } },
              { text: ", on one line however narrow the screen is." },
            ]}
          />
          <Text
            id="runs-styled"
            tone="muted"
            text={[
              { text: "Sale", tone: "danger", textStyle: "subheading" },
              { text: " ends " },
              { text: "tonight", highlight: "warning", marks: ["bold"] },
              { text: ": use " },
              { text: "SAVE10", marks: ["code"] },
              { text: " at checkout, or read the " },
              { text: "terms", tone: "neutral", link: navigate("/size-guide") },
              { text: "." },
            ]}
          />
          <Stack id="runs-card" padding="md" background="sunken" radius="md" a11yLabel="Back to the shop" onPress={navigate("/")}>
            <Text text={[{ text: "A pressable card, with a " }, { text: "link of its own", link: navigate("/size-guide") }, { text: " inside." }]} />
          </Stack>

          {/* Rich text: the same runs, in blocks; a heading of its own alignment, a divider, and a list continued from 3. */}
          <Text text="Rich text" textStyle="heading" heading={2} />
          <RichText
            id="rich"
            tone="neutral"
            content={{
              blocks: [
                { type: "heading", level: 3, align: "center", content: [{ text: "Release notes" }] },
                {
                  type: "paragraph",
                  content: [
                    { text: "Runs carry their own " },
                    { text: "tone", tone: "primary" },
                    { text: ", a " },
                    { text: "highlight", highlight: "success" },
                    { text: ", and a " },
                    { text: "text style", textStyle: "label", marks: ["italic"] },
                    { text: "." },
                  ],
                },
                { type: "divider" },
                {
                  type: "list",
                  ordered: true,
                  start: 3,
                  items: [[{ type: "paragraph", content: [{ text: "Third, after a break" }] }], [{ type: "paragraph", content: [{ text: "Fourth" }] }]],
                },
              ],
            }}
          />

          {/* Layers: the photo sets the size and the caption covers it, from md up; below md the caption is under it. */}
          <Text text="Layers" textStyle="heading" heading={2} />
          <Stack id="hero" direction={{ base: "column", md: "layers" }} radius="lg" clip>
            <Image id="hero-photo" media={PHOTO} aspect={{ base: 3 / 2, md: 21 / 9 }} />
            <Stack id="hero-caption" justify="end" align="start" padding={{ base: "none", md: "lg" }}>
              <Stack id="hero-card" gap="xs" padding="md" background="base" radius={{ base: "none", md: "md" }} shadow={{ base: "none", md: "md" }}>
                <Text text="Over the photo from md up" textStyle="heading" />
                <Text text="Below md, under it: one prop, a breakpoint map." tone="muted" />
              </Stack>
            </Stack>
          </Stack>

          {/* Corners, opacity, and order. */}
          <Text text="Corners, opacity, order" textStyle="heading" heading={2} />
          <Stack id="tiles" direction="row" gap="md" wrap>
            <Stack id="tile-a" padding="md" background="sunken" radiusTopStart="lg" radiusBottomEnd="lg" order={{ base: 0, md: 2 }}>
              <Text text="A: last from md up" />
            </Stack>
            <Stack id="tile-b" padding="md" background="sunken" radius="full" opacity={0.5}>
              <Text text="B: half opacity" />
            </Stack>
            <Stack id="tile-c" padding="md" background="sunken" radius={{ base: "none", md: "lg" }} order={{ base: -1, md: 0 }}>
              <Text text="C: first below md" />
            </Stack>
          </Stack>

          {/* Images: a blurhash until it loads, the focal point kept by the crop. */}
          <Text text="Image" textStyle="heading" heading={2} />
          <Stack id="images" direction="row" gap="md">
            <Image id="img-wide" media={PHOTO} width={{ fraction: 0.6 }} radius="md" />
            <Image id="img-square" media={PHOTO} aspect={1} width={{ fraction: 0.4 }} radius={{ base: "md", md: "full" }} />
          </Stack>

          <Text text="Video" textStyle="heading" heading={2} />
          <Video id="tour" video={TOUR} radius="md" maxWidth={720} />
          <Video id="loop" video={{ ...TOUR, alt: "" }} autoplay loop controls={false} aspect={21 / 9} fit="cover" radius="md" maxWidth={720} />

          <Text text="Embed" textStyle="heading" heading={2} />
          <Embed id="map" url={MAP} title="A map of Westminster" aspect={{ base: 4 / 3, md: 16 / 9 }} radius="md" maxWidth={720} />
          <Embed id="blocked" url="https://example.com/" title="Not allowed: renders nothing" />

          {/* Region: another view, in its own request, with its own events. */}
          <Text text="Region" textStyle="heading" heading={2} />
          <Region id="presses" path="/regions/presses" minHeight={44} />

          <Text text="Inputs" textStyle="heading" heading={2} />
          <Stack id="inputs" gap="md" maxWidth={420}>
            <TextField value={state("name")} label="Name" placeholder="Ada" />
            <Select
              value={state("size")}
              label="Size"
              placeholder="Choose a size"
              options={[
                { value: "s", label: "Small" },
                { value: "m", label: "Medium" },
                { value: "l", label: "Large" },
                { value: "xl", label: "Extra large (sold out)", disabled: true },
              ]}
            />
            <DateField value={state("date")} label="Delivery date" min="2026-01-01" max="2027-12-31" />
            <Checkbox checked={state("gift")} label="It's a gift" />
            <Switch checked={state("news")} label="Send me news" />
            <Text text={state("size")} tone="primary" />
            <Text text={state("date")} tone="primary" />
          </Stack>
        </Stack>
      </Screen>
    ),
    state: { name: "", size: "", date: "", gift: false, news: true },
    theme: THEME,
  }),
});
