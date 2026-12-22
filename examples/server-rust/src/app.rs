//! The example app: the same views, events, ids, and state keys as
//! examples/server/src/app.tsx, so the unchanged web and native clients work
//! against it.

use crate::components::*;
use crate::data::{self, Cart, FEED_PAGES, Post};
use schemars::JsonSchema;
use serde::Deserialize;
use std::collections::HashSet;
use viewdat::{
    App, AppHandle, Args, ChannelParams, Concurrency, Cors, Ctx, Dimension, Document, Node, Op,
    Presentation, Responsive, Route, SectionDef, ServerAction, Value, back, defer, env,
    feed_window, json, navigate, ops, refresh, section, server, state,
};

/// The brand theme (protocol §15) every view names. The id is immutable: a changed theme gets a new id (`shop@2`).
const THEME: &str = "shop@1";

/// `GET /_viewdat/themes/{id}`: public and cached forever, so it answers from the id alone. The clients decide what
/// may be overridden (tone, radius, fonts); a tone value has the shape std's components read.
fn shop_theme() -> Value {
    json!({
        "tokens": {
            "tone": { "primary": { "color": "#7c3aed", "onColor": "#ffffff", "subtle": "#ede9fe" } },
            "radius": { "md": 12, "lg": 20 },
        },
        "dark": { "tone": { "primary": { "color": "#a78bfa", "onColor": "#1e1b4b", "subtle": "#4c1d95" } } },
    })
}

/// Demo auth: "Authorization: Bearer <user>", defaulting to one shared demo user.
pub struct User {
    pub id: String,
}

viewdat::impl_viewdat_user!(User, id);

/// The origins of `VIEWDAT_DEV_ORIGINS` (comma-separated), or the example web client's dev servers.
fn dev_origins() -> Vec<String> {
    std::env::var("VIEWDAT_DEV_ORIGINS")
        .unwrap_or_else(|_| {
            "http://localhost:5173,http://localhost:5174,http://localhost:5175".to_owned()
        })
        .split(',')
        .map(str::trim)
        .filter(|o| !o.is_empty())
        .map(str::to_owned)
        .collect()
}

pub fn app() -> AppHandle {
    App::new(catalog())
        // Development only: CORS for a list of browser origins, with credentials.
        .cors(Cors::new(dev_origins()).credentials(true))
        .auth(|ctx: Ctx| async move {
            let id = ctx
                .header("authorization")
                .map(|h| h.strip_prefix("Bearer").map(str::trim_start).unwrap_or(h))
                .filter(|id| !id.is_empty())
                .unwrap_or("demo")
                .to_owned();
            Ok(User { id })
        })
        .themes(|_ctx: Ctx, id: String| async move { (id == THEME).then(shop_theme) })
        .view(
            "/",
            Route::new(home).varies([Dimension::Locale, Dimension::Catalog]),
        )
        .view(
            "/regions/promo",
            Route::new(promo).varies([Dimension::Catalog, Dimension::User]),
        )
        .view(
            "/product/:sku",
            Route::new(product).varies([Dimension::Locale, Dimension::Catalog]),
        )
        // Live cart: every tab and device of a user sees cart changes.
        .channel("cart/:user", |ctx: Ctx, p: ChannelParams| async move {
            Ok::<_, viewdat::Error>(ctx.user::<User>()?.id == p["user"])
        })
        .section(
            "cart.items",
            SectionDef::new(cart_items_section).varies([Dimension::Locale, Dimension::Catalog]),
        )
        .section(
            "cart.total",
            SectionDef::new(cart_total_section).varies([Dimension::Locale, Dimension::Catalog]),
        )
        .section(
            "cart.badge",
            SectionDef::new(cart_badge_section).varies([Dimension::Catalog]),
        )
        .view(
            "/cart",
            Route::new(cart)
                .event("cart.remove", cart_remove)
                .event("cart.applyPromo", cart_apply_promo)
                .event("cart.reset", cart_reset),
        )
        .view("/size-guide", size_guide)
        .view(
            "/regions/presses",
            Route::new(presses).event("presses.add", presses_add),
        )
        .view("/region", region_page)
        .view(
            "/signup",
            Route::new(signup).event("auth.signup", auth_signup),
        )
        .view("/welcome", welcome)
        .view(
            "/feed",
            Route::new(feed)
                .event("feed.more", feed_more)
                .event("feed.page", feed_page)
                .event("post.setLike", post_set_like),
        )
        .build()
}

/// `encodeURIComponent`.
fn encode_component(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Locale-aware formatting happens on the server, for the client's locale.
/// (A small subset of `Intl.NumberFormat` for USD.)
fn money(cents: u32, locale: Option<&str>) -> String {
    let (units, rest) = (cents / 100, cents % 100);
    let digits = units.to_string();
    // Untrusted input: anything that isn't a plausible BCP 47 tag falls back to en-US.
    let lang = locale
        .filter(|l| {
            !l.is_empty()
                && l.len() <= 35
                && l.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .unwrap_or("en-US")
        .split(['-', '_'])
        .next()
        .unwrap_or("en");
    let (group, decimal) = match lang {
        "de" | "es" | "it" | "nl" | "pt" | "da" | "id" => (".", ","),
        "fr" | "nb" | "sv" | "fi" | "pl" | "cs" | "ru" => ("\u{202f}", ","),
        _ => (",", "."),
    };
    let mut grouped = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            grouped.push_str(group);
        }
        grouped.push(c);
    }
    match decimal {
        "." => format!("${grouped}.{rest:02}"),
        _ => format!("{grouped}{decimal}{rest:02}\u{a0}$"),
    }
}

// ── Home ────────────────────────────────────────────────────────────────────

/// Stands in for a slow recommendation service.
async fn recommend() -> Vec<&'static str> {
    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
    vec!["mug", "socks"]
}

async fn home(ctx: Ctx) -> Document {
    let locale = ctx.client().locale().map(str::to_owned);
    // Progressive document: the menu shows at once, recommendations stream in when ready.
    let recs_locale = locale.clone();
    let recs = defer("recs", Skeleton::new().lines(2), async move {
        let skus = recommend().await;
        let products = data::PRODUCTS.iter().filter(|p| skus.contains(&p.sku));
        Ok(Card::new().padding(Space::Md).child(
            Stack::new()
                .gap(Space::Xs)
                .child(
                    Text::new("Recommended for you")
                        .text_style(TextStyle::Heading)
                        .heading(2),
                )
                .children(products.map(|p| {
                    Text::new(format!(
                        "{} · {}",
                        p.name,
                        money(p.price, recs_locale.as_deref())
                    ))
                })),
        ))
    })
    .with_fallback(Text::new("Recommendations are unavailable right now.").tone(Tone::Muted));
    let item = |id: &str, title: &str, subtitle: &str, to: &str| {
        ListItem::new(title)
            .id(id)
            .subtitle(subtitle)
            .on_press(navigate(to))
    };
    let locale = locale.as_deref();
    let featured = data::PRODUCTS.iter().take(2).map(|p| {
        let price = money(p.price, locale);
        let card = ProductCard::new(p.name, price.as_str(), data::product_image(p))
            .id(format!("featured-{}", p.sku))
            .elevation(Elevation::Raised)
            .a11y_label(format!("{}, {price}", p.name))
            .on_press(navigate(format!("/product/{}", p.sku)));
        if p.sku == "tee" {
            card.badge("New")
        } else {
            card
        }
    });
    Document::new(
        Screen::new().id("root").title("Viewdat shop").child(
            Stack::new()
                .gap(Space::Md)
                .padding(Space::Lg)
                .child(Text::new("Viewdat example").text_style(TextStyle::Display).heading(1))
                .child(
                    Text::new("Every view here is described by the server and rendered with native components.")
                        .tone(Tone::Muted),
                )
                // From md up the page is two columns; the aside is hidden below md by the client's own breakpoint ($env).
                .child(
                    Stack::new()
                        .id("home-layout")
                        .direction(Responsive::base(StackDirection::Column).at(Breakpoint::Md, StackDirection::Row))
                        .gap(Space::Lg)
                        .child(
                            Stack::new()
                                .id("home-main")
                                .gap(Space::Md)
                                .width("fill")
                                .child(
                                    List::new()
                                        .id("menu")
                                        .child(item("go-cart", "Cart", "Ops, concurrency keys, pending state", "/cart"))
                                        .child(item("go-signup", "Sign up", "Server-side form validation", "/signup"))
                                        .child(item("go-feed", "Feed", "Infinite scroll with server windowing", "/feed")),
                                )
                                .child(Text::new("Featured").text_style(TextStyle::Heading).heading(2))
                                .child(
                                    Stack::new()
                                        .id("featured")
                                        .direction(StackDirection::Row)
                                        .wrap(true)
                                        .gap(Space::Md)
                                        .children(featured),
                                )
                                .child(recs),
                        )
                        .child(
                            Stack::new()
                                .id("home-aside")
                                .gap(Space::Sm)
                                .width(Responsive::base(json!("fill")).at(Breakpoint::Md, json!({ "fixed": 220 })))
                                .visible(env("breakpoint").min("md"))
                                .child(
                                    Card::new().padding(Space::Md).child(
                                        Stack::new()
                                            .gap(Space::Xs)
                                            .child(Text::new("Why server-driven?").text_style(TextStyle::Label))
                                            .child(
                                                Text::new("Copy, layout, and promos change without an app release.")
                                                    .tone(Tone::Muted)
                                                    .text_style(TextStyle::Caption),
                                            ),
                                    ),
                                ),
                        ),
                ),
        ),
    )
    .with_theme(THEME)
    .with_meta("title", "Viewdat shop")
    .with_meta(
        "head",
        json!({
            "description": "A server-driven shop: every screen is a document the server describes.",
            "openGraph": { "title": "Viewdat shop", "description": "A server-driven shop.", "type": "website" },
        }),
    )
}

// ── Region: a view the clients embed in a screen of their own ─────────────────
// A promo that shows until the user applies a code, then answers 204 (an empty view): the client renders nothing.

async fn promo(ctx: Ctx) -> viewdat::Result<Document> {
    if data::with_user(ctx.identity()?, |u| u.promo.is_some()) {
        return Ok(Document::empty());
    }
    Ok(Document::new(
        Card::new()
            .id("promo")
            .padding(Space::Md)
            .elevation(Elevation::Raised)
            .child(
                Stack::new()
                    .gap(Space::Xs)
                    .child(
                        Text::new("Today only")
                            .text_style(TextStyle::Label)
                            .tone(Tone::Primary),
                    )
                    .child(Text::new("Use code SAVE10 for 10% off your cart."))
                    .child(
                        Button::new("See your cart")
                            .variant(ButtonVariant::Outline)
                            .on_press(navigate("/cart")),
                    ),
            ),
    )
    .with_theme(THEME))
}

// ── Product ──────────────────────────────────────────────────────────────────

async fn product(ctx: Ctx) -> viewdat::Result<Document> {
    let p = data::PRODUCTS
        .iter()
        .find(|p| Some(p.sku) == ctx.param("sku"))
        .ok_or_else(|| viewdat::Error::not_found("no such product"))?;
    let price = money(p.price, ctx.client().locale());
    Ok(
        Document::new(
            Screen::new().id("root").title(p.name).child(
                Stack::new()
                    .gap(Space::Md)
                    .padding(Space::Lg)
                    .child(
                        Image::new(data::product_image(p))
                            .id("product-image")
                            .aspect(1.6)
                            .radius(Radius::Lg),
                    )
                    .child(Text::new(p.name).text_style(TextStyle::Title).heading(1))
                    .child(Text::new(price.as_str()).text_style(TextStyle::Heading).tone(Tone::Primary))
                    .child(Text::new(p.blurb).tone(Tone::Muted))
                    .child(Button::new("Go to cart").on_press(navigate("/cart"))),
            ),
        )
        .with_theme(THEME)
        .with_meta("title", p.name)
        .with_meta(
            "head",
            json!({
                "description": p.blurb,
                "openGraph": { "title": p.name, "description": format!("{} {price}", p.blurb), "type": "product" },
            }),
        ),
    )
}

// ── Cart: sections own stable ids; events return targeted ops ────────────────

fn cart_items(cart: &Cart, locale: Option<&str>) -> List {
    List::new()
        .id("cart-items")
        .gap(Space::Sm)
        .empty(Text::new("Your cart is empty.").tone(Tone::Muted))
        .children(cart.items.iter().map(|item| {
            ListItem::new(item.name)
                .id(format!("item-{}", item.sku))
                .subtitle(money(item.price, locale))
                .child(
                    Button::new("Remove")
                        .tone(Tone::Danger)
                        .variant(ButtonVariant::Outline)
                        .busy(state(format!("removing-{}", item.sku)))
                        .a11y_label(format!("Remove {}", item.name))
                        .on_press(
                            server("cart.remove")
                                .args(json!({ "sku": item.sku }))
                                .pending(format!("removing-{}", item.sku))
                                .concurrency(Concurrency::Drop)
                                .concurrency_key(format!("remove-{}", item.sku))
                                .on_error(
                                    ToastShow::new("Couldn't remove that item").tone(Tone::Danger),
                                ),
                        ),
                )
        }))
}

fn cart_total(cart: &Cart, locale: Option<&str>) -> Card {
    let mut lines = Stack::new().gap(Space::Xs).child(Text::new(format!(
        "Subtotal {}",
        money(cart.subtotal, locale)
    )));
    if cart.discount > 0 {
        let promo = cart.promo.as_deref().unwrap_or("");
        lines = lines.child(
            Text::new(format!("Promo {promo}: −{}", money(cart.discount, locale)))
                .tone(Tone::Success),
        );
    }
    lines = lines.child(
        Text::new(format!("Total {}", money(cart.total, locale))).text_style(TextStyle::Subheading),
    );
    Card::new().id("cart-total").padding(Space::Md).child(lines)
}

fn cart_badge(cart: &Cart) -> Badge {
    let n = cart.items.len();
    Badge::new(n)
        .id("cart-badge")
        .tone(if n > 0 { Tone::Primary } else { Tone::Neutral })
}

// Events publish section references, not rendered nodes: each subscriber's stream
// connection renders them in that subscriber's locale and catalog version.

#[derive(Deserialize)]
struct CartParams {
    user: String,
}

async fn cart_items_section(ctx: Ctx, p: CartParams) -> viewdat::Result<List> {
    Ok(cart_items(&data::cart_of(&p.user), ctx.client().locale()))
}

async fn cart_total_section(ctx: Ctx, p: CartParams) -> viewdat::Result<Card> {
    Ok(cart_total(&data::cart_of(&p.user), ctx.client().locale()))
}

async fn cart_badge_section(_ctx: Ctx, p: CartParams) -> viewdat::Result<Node> {
    Ok(cart_badge(&data::cart_of(&p.user)).into())
}

fn cart_channel(user: &str) -> String {
    format!("cart/{user}")
}

/// Tells the user's other tabs and devices that the cart changed. A failure
/// is logged, not returned: the event itself succeeded, and the other tabs
/// catch up on their next refresh.
async fn publish_cart(ctx: &Ctx, user: &str) {
    let params = json!({ "user": user });
    let r = ctx
        .app()
        .publish(
            cart_channel(user),
            vec![
                ops::replace(section("cart.items", &params).with_id("cart-items")),
                ops::replace(section("cart.total", &params).with_id("cart-total")),
                ops::replace(section("cart.badge", &params).with_id("cart-badge")),
            ],
        )
        .await;
    if let Err(e) = r {
        eprintln!("[example] publishing cart/{user} failed: {e}");
    }
}

fn apply_promo() -> ServerAction {
    server("cart.applyPromo")
        .send(["promo"])
        .pending("applying")
        .concurrency(Concurrency::Drop)
}

async fn cart(ctx: Ctx) -> viewdat::Result<Document> {
    let id = ctx.identity()?;
    let cart = data::cart_of(id);
    let locale = ctx.client().locale();
    let badge = cart_badge(&cart);
    Ok(Document::new(
        Screen::new().id("root").title("Cart").child(
            Stack::new()
                .gap(Space::Md)
                .padding(Space::Lg)
                .child(
                    Stack::new()
                        .direction(StackDirection::Row)
                        .gap(Space::Sm)
                        .align(StackAlign::Center)
                        .child(
                            Text::new("Your cart")
                                .text_style(TextStyle::Title)
                                .heading(1),
                        )
                        .child(badge),
                )
                .child(cart_items(&cart, locale))
                .child(Divider::new())
                .child(
                    TextField::new(state("promo"))
                        .label("Promo code")
                        .placeholder("Try SAVE10")
                        .error(state("promoError"))
                        .on_submit(apply_promo()),
                )
                .child(
                    Button::new("Apply promo")
                        .busy(state("applying"))
                        .on_press(apply_promo()),
                )
                .child(cart_total(&cart, locale))
                .child(
                    Button::new("Size guide")
                        .variant(ButtonVariant::Outline)
                        .on_press(navigate("/size-guide").presentation(Presentation::Sheet)),
                )
                .child(
                    Button::new("Reset demo cart")
                        .tone(Tone::Muted)
                        .variant(ButtonVariant::Text)
                        .on_press(server("cart.reset")),
                ),
        ),
    )
    .with_state("promo", "")
    .with_state("promoError", "")
    .with_state("applying", false)
    .with_channel(cart_channel(id))
    .with_theme(THEME)
    .with_meta("title", "Cart")
    .with_meta(
        "head",
        json!({ "description": "Review your cart and apply a promo code.", "robots": "noindex" }),
    ))
}

#[derive(Deserialize)]
struct RemoveArgs {
    sku: String,
}

async fn cart_remove(ctx: Ctx, args: RemoveArgs) -> viewdat::Result<Vec<Op>> {
    let id = ctx.identity()?;
    data::with_user(id, |u| u.cart.retain(|s| *s != args.sku));
    let cart = data::cart_of(id);
    let locale = ctx.client().locale();
    publish_cart(&ctx, id).await;
    Ok(ops![
        // The row may already be gone (removed on another device), so don't force a refresh.
        if cart.items.is_empty() {
            Op::from(ops::replace(cart_items(&cart, locale)))
        } else {
            Op::from(
                ops::remove(format!("item-{}", args.sku))
                    .if_exists()
                    .animate(true),
            )
        },
        ops::replace(cart_total(&cart, locale)),
        ops::replace(cart_badge(&cart)),
        ToastShow::new("Removed"),
    ])
}

#[derive(Deserialize)]
struct PromoState {
    promo: String,
}

async fn cart_apply_promo(ctx: Ctx) -> viewdat::Result<Vec<Op>> {
    let PromoState { promo } = ctx.state()?;
    let code = promo.trim().to_uppercase();
    if data::promo_rate(&code).is_none() {
        let message = if code.is_empty() {
            "Enter a code".to_owned()
        } else {
            format!("\"{code}\" isn't a valid code")
        };
        return Ok(ops![ops::set_state(json!({ "promoError": message }))]);
    }
    let id = ctx.identity()?;
    data::with_user(id, |u| u.promo = Some(code));
    publish_cart(&ctx, id).await;
    Ok(ops![
        ops::set_state(json!({ "promo": "", "promoError": "" })),
        ops::replace(cart_total(&data::cart_of(id), ctx.client().locale(),)),
        ToastShow::new("Promo applied").tone(Tone::Success),
    ])
}

async fn cart_reset(ctx: Ctx) -> viewdat::Result<Vec<Op>> {
    let id = ctx.identity()?;
    data::with_user(id, |u| {
        u.cart = vec!["tee".into(), "mug".into(), "socks".into()];
        u.promo = None;
    });
    publish_cart(&ctx, id).await;
    Ok(ops![refresh()])
}

async fn size_guide(_ctx: Ctx) -> Document {
    Document::new(
        Screen::new().id("root").title("Size guide").child(
            Stack::new()
                .gap(Space::Sm)
                .padding(Space::Lg)
                .child(
                    Text::new("Size guide")
                        .text_style(TextStyle::Title)
                        .heading(1),
                )
                .children(["S — 34-36", "M — 38-40", "L — 42-44", "XL — 46-48"].map(Text::new))
                .child(Button::new("Done").on_press(back())),
        ),
    )
    .with_theme(THEME)
}

// ── std Region: a page loads another view of this server in its own request ──

/// The count lives in this process, for the demo only.
static PRESSES: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

fn presses_row() -> Stack {
    let count = PRESSES.load(std::sync::atomic::Ordering::Relaxed);
    Stack::new()
        .id("root")
        .direction(StackDirection::Row)
        .gap(Space::Md)
        .align(StackAlign::Center)
        .child(Text::new(format!("Pressed {count} times")).id("presses-count"))
        .child(
            Button::new("Press")
                .id("presses-add")
                .on_press(server("presses.add")),
        )
}

async fn presses(_ctx: Ctx) -> Document {
    Document::new(presses_row()).with_meta("head", json!({ "robots": "noindex" }))
}

async fn presses_add(_ctx: Ctx) -> Vec<Op> {
    PRESSES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    ops![ops::replace(presses_row())]
}

async fn region_page(_ctx: Ctx) -> Document {
    Document::new(
        Screen::new().id("root").title("Region").child(
            Stack::new()
                .gap(Space::Md)
                .padding(Space::Lg)
                .child(Text::new("Region").text_style(TextStyle::Title).heading(1))
                .child(Text::new(
                    "The counter below is another view of this server, loaded in its own request. \
                     Its button sends its event to that view.",
                ))
                .child(
                    Region::new("/regions/presses")
                        .id("presses")
                        .min_height(44.0),
                ),
        ),
    )
    .with_theme(THEME)
}

// ── Sign-up form: validation rules live only on the server ──────────────────

async fn signup(_ctx: Ctx) -> Document {
    Document::new(
        Screen::new().id("root").title("Sign up").child(
            Stack::new()
                .gap(Space::Md)
                .padding(Space::Lg)
                .child(
                    Text::new("Create an account")
                        .text_style(TextStyle::Title)
                        .heading(1),
                )
                .child(
                    TextField::new(state("email"))
                        .label("Email")
                        .placeholder("you@example.com")
                        .error(state("emailError")),
                )
                .child(
                    TextField::new(state("password"))
                        .label("Password")
                        .secure(true)
                        .error(state("passwordError")),
                )
                .child(
                    Button::new("Create account")
                        .id("signup")
                        .busy(state("submitting"))
                        .on_press(
                            server("auth.signup")
                                .send(["email", "password"])
                                .pending("submitting")
                                .concurrency(Concurrency::Drop),
                        ),
                ),
        ),
    )
    .with_state("email", "")
    .with_state("password", "")
    .with_state("emailError", "")
    .with_state("passwordError", "")
    .with_state("submitting", false)
    .with_theme(THEME)
}

/// `^[^@\s]+@[^@\s]+\.[^@\s]+$`
fn valid_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    let ok = |s: &str| !s.is_empty() && !s.contains('@') && !s.chars().any(char::is_whitespace);
    ok(local)
        && ok(domain)
        && domain
            .char_indices()
            .any(|(i, c)| c == '.' && i > 0 && i + 1 < domain.len())
}

#[derive(Deserialize)]
struct SignupState {
    email: String,
    password: String,
}

async fn auth_signup(ctx: Ctx) -> viewdat::Result<Vec<Op>> {
    let SignupState { email, password } = ctx.state()?;
    let id = ctx.identity()?;
    let taken = data::with_user(id, |u| u.accounts.contains(&email.to_lowercase()));
    let email_error = if !valid_email(&email) {
        "Enter a valid email"
    } else if taken {
        "That email is already registered"
    } else {
        ""
    };
    let password_error = if password.encode_utf16().count() < 8 {
        "Use at least 8 characters"
    } else {
        ""
    };
    if !email_error.is_empty() || !password_error.is_empty() {
        return Ok(ops![ops::set_state(
            json!({ "emailError": email_error, "passwordError": password_error }),
        )]);
    }
    data::with_user(id, |u| u.accounts.insert(email.to_lowercase()));
    Ok(ops![
        navigate(format!("/welcome?email={}", encode_component(&email))).replace(),
    ])
}

async fn welcome(ctx: Ctx) -> Document {
    let email = ctx.query("email").unwrap_or("you");
    Document::new(
        Screen::new().id("root").title("Welcome").child(
            Stack::new()
                .gap(Space::Md)
                .padding(Space::Lg)
                .child(
                    Text::new("Welcome!")
                        .text_style(TextStyle::Display)
                        .heading(1),
                )
                .child(Text::new(format!("Signed up as {email}.")))
                .child(Button::new("Go shopping").on_press(navigate("/cart").replace())),
        ),
    )
    .with_theme(THEME)
}

// ── Feed: infinite scroll, windowed to 5 live pages, likes bound to state ───────

const WINDOW: i64 = 5;

fn like_label(p: &Post, liked: bool) -> String {
    format!("♥ {}", p.likes + liked as i64)
}

/// The like action for a post currently `liked`. Its preview shows the label the tap will
/// produce (the opposite), and the response re-arms it for the new value.
fn like_action(p: &Post, liked: bool) -> ServerAction {
    server("post.setLike")
        .args(json!({ "id": p.id }))
        .send([format!("liked-{}", p.id)])
        .concurrency(Concurrency::Latest)
        .concurrency_key(format!("like-{}", p.id))
        .optimistic([ops::update(format!("like-{}", p.id)).prop("label", like_label(p, !liked))])
}

fn post_row(p: &Post, liked: bool) -> ListItem {
    let key = format!("liked-{}", p.id);
    ListItem::new(format!("@{}", p.author))
        .id(format!("post-{}", p.id))
        .subtitle(p.text.as_str())
        // `checked` is bound to state, so the box flips at once; the optimistic preview
        // updates the count in the same frame.
        .child(
            Checkbox::new(state(key.as_str()))
                .id(format!("like-{}", p.id))
                .label(like_label(p, liked))
                .a11y_label(format!("Like post {}", p.id))
                .on_change(like_action(p, liked)),
        )
}

fn page(n: i64, likes: &HashSet<i64>) -> Stack {
    Stack::new()
        .id(format!("page-{n}"))
        .gap(Space::Sm)
        .children(
            data::page(n)
                .iter()
                .map(|p| post_row(p, likes.contains(&p.id))),
        )
}

fn placeholder(n: i64) -> PagePlaceholder {
    PagePlaceholder::new(1600)
        .id(format!("page-{n}"))
        .on_appear(server("feed.page").args(json!({ "page": n })).once())
}

fn more(next: i64) -> Option<ServerAction> {
    (next < FEED_PAGES).then(|| {
        server("feed.more")
            .args(json!({ "page": next }))
            .concurrency(Concurrency::Drop)
    })
}

/// Like labels read state, so the like buttons for every visible post live in state.
fn like_state(pages: &[i64], likes: &HashSet<i64>) -> viewdat::Object {
    pages
        .iter()
        .flat_map(|n| data::page(*n))
        .map(|p| (format!("liked-{}", p.id), likes.contains(&p.id).into()))
        .collect()
}

fn likes_of(ctx: &Ctx) -> viewdat::Result<HashSet<i64>> {
    Ok(data::with_user(ctx.identity()?, |u| u.likes.clone()))
}

async fn feed(ctx: Ctx) -> viewdat::Result<Document> {
    let likes = likes_of(&ctx)?;
    let mut list = List::new()
        .id("feed")
        .gap(Space::Md)
        .header(Text::new("Feed").text_style(TextStyle::Title).heading(1))
        .child(page(0, &likes));
    if let Some(a) = more(1) {
        list = list.on_end_reached(a);
    }
    Ok(
        Document::new(Screen::new().id("root").title("Feed").child(list))
            .with_state_map(like_state(&[0], &likes))
            .with_theme(THEME),
    )
}

#[derive(Deserialize)]
struct PageArgs {
    page: u32,
}

async fn feed_more(ctx: Ctx, PageArgs { page: n }: PageArgs) -> viewdat::Result<Vec<Op>> {
    let n = n as i64;
    let likes = likes_of(&ctx)?;
    let mut out = ops![ops::set_state(like_state(&[n], &likes))];
    // Append the page, keep at most WINDOW real pages (the oldest becomes a placeholder with the
    // same id), and point `endReached` at the next one.
    out.extend(
        feed_window("feed", n, page(n, &likes), WINDOW, placeholder)
            .next(more(n + 1))
            .ops(),
    );
    Ok(out)
}

async fn feed_page(ctx: Ctx, PageArgs { page: n }: PageArgs) -> viewdat::Result<Vec<Op>> {
    let n = n as i64;
    let likes = likes_of(&ctx)?;
    Ok(ops![
        ops::set_state(like_state(&[n], &likes)),
        ops::replace(page(n, &likes)).if_exists(),
    ])
}

/// Post ids are never negative: `-5` is rejected as `invalid_args` (400).
#[derive(Deserialize, JsonSchema)]
struct LikeArgs {
    id: u32,
}

async fn post_set_like(
    ctx: Ctx,
    Args(LikeArgs { id }): Args<LikeArgs>,
) -> viewdat::Result<Vec<Op>> {
    let id = id as i64;
    let sent: std::collections::HashMap<String, bool> = ctx.state()?;
    let liked = sent.get(&format!("liked-{id}")) == Some(&true);
    data::with_user(ctx.identity()?, |u| {
        if liked {
            u.likes.insert(id);
        } else {
            u.likes.remove(&id);
        }
    });
    let p = data::post(id);
    // The response confirms the state and the label, and re-arms the preview for the next tap.
    Ok(ops![
        ops::set_state(json!({ format!("liked-{id}"): liked })),
        ops::update(format!("like-{id}"))
            .prop("label", like_label(&p, liked))
            .on("change", like_action(&p, liked)),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn views_render_and_validate_against_the_catalog() {
        let app = app();
        for path in [
            "/",
            "/cart",
            "/size-guide",
            "/signup",
            "/welcome?email=a%40b.c",
            "/feed",
            "/product/tee",
            "/regions/promo",
            "/region",
            "/regions/presses",
        ] {
            let res = app
                .test()
                .view(path)
                .user(User {
                    id: format!("t-{path}"),
                })
                .await
                .unwrap();
            assert_eq!(res.status, 200, "{path}");
        }
        let welcome = app.test().view("/welcome?email=a%40b.c").await.unwrap();
        assert_eq!(
            welcome.doc()["root"]["children"][0]["children"][1]["props"]["text"],
            "Signed up as a@b.c."
        );
    }

    #[tokio::test]
    async fn cart_events_match_the_typescript_server() {
        let app = app();
        let u = || User {
            id: "cart-test".into(),
        };
        let cart = app.test().view("/cart").user(u()).await.unwrap();
        assert_eq!(cart.find("cart-badge").unwrap()["props"]["count"], 3);
        let ops = app
            .test()
            .event("/cart", "cart.remove")
            .args(json!({ "sku": "mug" }))
            .user(u())
            .await
            .unwrap();
        assert_eq!(
            ops[0],
            json!({ "op": "remove", "id": "item-mug", "animate": true, "ifExists": true })
        );
        assert_eq!(
            ops[3],
            json!({ "op": "run", "action": { "do": "toast.show", "text": "Removed" } })
        );
        assert!(ops[1].to_string().contains("Total $33.00"), "{}", ops[1]);
        let bad = app
            .test()
            .event("/cart", "cart.applyPromo")
            .state(json!({ "promo": "bogus" }))
            .user(u())
            .await
            .unwrap();
        assert_eq!(
            bad,
            vec![
                json!({ "op": "setState", "values": { "promoError": "\"BOGUS\" isn't a valid code" } })
            ]
        );
    }

    #[tokio::test]
    async fn signup_and_feed_events() {
        let app = app();
        let u = || User {
            id: "signup-test".into(),
        };
        let ok = app
            .test()
            .event("/signup", "auth.signup")
            .state(json!({ "email": "new@example.com", "password": "longenough" }))
            .user(u())
            .await
            .unwrap();
        assert_eq!(
            ok,
            vec![
                json!({ "op": "run", "action": { "do": "navigate", "to": "/welcome?email=new%40example.com", "replace": true } })
            ]
        );
        let more = app
            .test()
            .event("/feed", "feed.more")
            .args(json!({ "page": 5 }))
            .user(u())
            .await
            .unwrap();
        assert_eq!(more[2]["op"], "replace");
        assert_eq!(more[2]["node"]["type"], "PagePlaceholder");
        let like = app
            .test()
            .event("/feed", "post.setLike")
            .args(json!({ "id": 0 }))
            .state(json!({ "liked-0": true }))
            .user(u())
            .await
            .unwrap();
        assert_eq!(
            like,
            vec![
                json!({ "op": "setState", "values": { "liked-0": true } }),
                json!({
                    "op": "update", "id": "like-0", "props": { "label": "♥ 1" },
                    "on": { "change": {
                        "do": "server", "event": "post.setLike", "args": { "id": 0 }, "send": ["liked-0"],
                        "concurrency": "latest", "concurrencyKey": "like-0",
                        "optimistic": [ { "op": "update", "id": "like-0", "props": { "label": "♥ 0" } } ]
                    } }
                }),
            ]
        );
        let negative = app
            .test()
            .event("/feed", "post.setLike")
            .args(json!({ "id": -5 }))
            .state(json!({ "liked--5": true }))
            .user(u())
            .await
            .unwrap_err();
        assert_eq!((negative.status(), negative.code()), (400, "invalid_args"));
    }

    #[tokio::test]
    async fn home_streams_recommendations_after_the_menu() {
        let res = app().test().progressive("/").await.unwrap();
        assert_eq!(res.content_type, "application/vnd.viewdat+ndjson");
        assert_eq!(res.lines[0]["deferred"], json!(["recs"]));
        let recs = &res.lines[1]["ops"][0];
        assert_eq!(
            (recs["op"].as_str(), recs["id"].as_str()),
            (Some("replace"), Some("recs"))
        );
        let text = recs.to_string();
        assert!(
            text.contains("Recommended for you") && text.contains("Server-driven mug · $14.00"),
            "{text}"
        );
    }

    #[tokio::test]
    async fn cart_events_publish_to_the_users_other_tabs() {
        let app = app();
        let u = || User { id: "live".into() };
        let tab = app
            .test()
            .stream()
            .channels(["cart/live", "cart/someone-else"])
            .user(u())
            .await
            .unwrap();
        assert_eq!(
            tab.next().await,
            json!({ "channel": "cart/live", "seq": 0, "ops": [] })
        );
        assert_eq!(tab.next().await["error"]["code"], "forbidden");
        app.test()
            .event("/cart", "cart.remove")
            .args(json!({ "sku": "tee" }))
            .user(u())
            .await
            .unwrap();
        let msg = tab.next().await;
        assert_eq!(msg["seq"], 1);
        let ids: Vec<&str> = msg["ops"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| o["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["cart-items", "cart-total", "cart-badge"]);
        assert_eq!(msg["ops"][2]["node"]["props"]["count"], 2);
    }

    #[tokio::test]
    async fn the_promo_region_is_empty_once_a_promo_is_applied() {
        let app = app();
        let u = || User {
            id: "promo-test".into(),
        };
        let before = app.test().view("/regions/promo").user(u()).await.unwrap();
        assert_eq!(before.status, 200);
        assert_eq!(before.doc()["root"]["id"], "promo");
        assert_eq!(before.doc()["theme"], "shop@1");
        app.test()
            .event("/cart", "cart.applyPromo")
            .state(json!({ "promo": "save10" }))
            .user(u())
            .await
            .unwrap();
        let after = app.test().view("/regions/promo").user(u()).await.unwrap();
        assert_eq!(after.status, 204);
    }

    #[tokio::test]
    async fn product_view_has_head_metadata_and_unknown_skus_are_404() {
        let app = app();
        let res = app.test().view("/product/mug").await.unwrap();
        let doc = res.doc();
        assert_eq!(doc["theme"], "shop@1");
        assert_eq!(doc["meta"]["title"], "Server-driven mug");
        assert_eq!(doc["meta"]["head"]["openGraph"]["type"], "product");
        assert_eq!(
            doc["meta"]["head"]["openGraph"]["description"],
            "Holds 350 ml. The handle is rendered natively. $14.00"
        );
        let missing = app.test().view("/product/nope").await.unwrap_err();
        assert_eq!(missing.status(), 404);
    }

    #[tokio::test]
    async fn home_hides_the_aside_below_md_and_names_the_theme() {
        let res = app().test().view("/").await.unwrap();
        let doc = res.doc();
        assert_eq!(doc["theme"], "shop@1");
        assert_eq!(doc["meta"]["head"]["openGraph"]["type"], "website");
        assert_eq!(
            res.find("home-aside").unwrap()["visible"],
            json!({ "$env": "breakpoint", "min": "md" })
        );
        assert_eq!(
            res.find("home-layout").unwrap()["props"]["direction"],
            json!({ "base": "column", "md": "row" })
        );
    }

    #[test]
    fn money_formats_like_intl_for_en_us() {
        assert_eq!(money(3300, None), "$33.00");
        assert_eq!(money(123456, Some("en-GB")), "$1,234.56");
        assert_eq!(money(5, Some("en-US")), "$0.05");
        assert_eq!(
            money(5, Some("<script>")),
            "$0.05",
            "invalid locales fall back"
        );
    }

    #[test]
    fn emails_validate_like_the_regex() {
        for (e, ok) in [
            ("a@b.c", true),
            ("a@b", false),
            ("a@.c", false),
            ("a@b.", false),
            ("a b@c.d", false),
            ("a@b@c.d", false),
            ("x@a.b.c", true),
        ] {
            assert_eq!(valid_email(e), ok, "{e}");
        }
    }
}
