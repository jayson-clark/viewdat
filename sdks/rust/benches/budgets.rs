//! Server SDK budgets (docs/guide/performance.md):
//! - encode and version-check a 2,000-node document: < 2 ms
//! - per-event overhead (routing, args validation, encoding): < 0.25 ms
//! - stream tier: publish to delivery for 5,000 subscribers in one variant, p99 < 250 ms
//! - stream tier: idle memory per SSE connection < 50 KB (the SDK's own allocations)
//!
//! Each check also has a regression limit, a multiple of the result recorded on the reference
//! machine (M5 Pro, 2026-12-03); the tighter of the two applies. Timings get 3x (run-to-run
//! variance on a busy machine) and scale by the machine slowdown; memory gets 2x.
//!
//! `cargo bench --all-features` (release). Exits non-zero on a budget regression.

#[path = "../tests/support/shop.rs"]
mod shop;

use bytes::Bytes;
use serde::Deserialize;
use shop::*;
use std::hint::black_box;
use std::time::{Duration, Instant};
use viewdat::{
    App, AppHandle, Catalog, Concurrency, Ctx, Document, Encoder, Logger, Mode, Op, Route, json,
    ops, server, state,
};

/// Counts live heap bytes, for the idle-connection budget.
struct Counting;
static LIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
unsafe impl std::alloc::GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: std::alloc::Layout) -> *mut u8 {
        LIVE.fetch_add(l.size(), std::sync::atomic::Ordering::Relaxed);
        unsafe { std::alloc::System.alloc(l) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: std::alloc::Layout) {
        LIVE.fetch_sub(l.size(), std::sync::atomic::Ordering::Relaxed);
        unsafe { std::alloc::System.dealloc(p, l) }
    }
    unsafe fn realloc(&self, p: *mut u8, l: std::alloc::Layout, n: usize) -> *mut u8 {
        LIVE.fetch_add(n, std::sync::atomic::Ordering::Relaxed);
        LIVE.fetch_sub(l.size(), std::sync::atomic::Ordering::Relaxed);
        unsafe { std::alloc::System.realloc(p, l, n) }
    }
}
#[global_allocator]
static GLOBAL: Counting = Counting;

struct Quiet;
impl Logger for Quiet {
    fn warn(&self, _: &str) {}
    fn error(&self, _: &str) {}
}

fn catalog() -> Catalog {
    Catalog::from_file(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/shop.catalog.json"
    ))
    .unwrap()
}

/// 400 rows × 5 nodes + the root = 2,001 nodes, with props, token values, state references, and actions.
fn document() -> Document {
    let rows = (0..400).map(|i| {
        ListItem::new(format!("Item {i}"))
            .id(format!("item-{i}"))
            .subtitle(format!("${}.00", i % 90))
            .child(
                Text::new(format!("Row {i} description text"))
                    .variant(TextStyle::Body)
                    .tone(Tone::Neutral),
            )
            .child(Badge::new(i).id(format!("badge-{i}")))
            .child(
                Text::new(state(format!("note-{i}")))
                    .lines(2)
                    .tone(Tone::Info),
            )
            .child(
                Button::new("Remove")
                    .id(format!("remove-{i}"))
                    .tone(Tone::Danger)
                    .busy(state(format!("removing-{i}")))
                    .on_press(
                        server("cart.remove")
                            .args(json!({ "sku": format!("sku-{i}") }))
                            .pending(format!("removing-{i}"))
                            .concurrency(Concurrency::Drop)
                            .concurrency_key(format!("remove-{i}"))
                            .on_error(ToastShow::new("Couldn't remove").tone(Tone::Danger)),
                    ),
            )
    });
    Document::new(List::new().id("root").gap(Space::Md).children(rows))
        .with_path("/cart")
        .with_state("promo", "")
        .with_meta("title", "Cart")
}

fn count(n: &serde_json::Value) -> usize {
    1 + n["children"]
        .as_array()
        .map(|c| c.iter().map(count).sum())
        .unwrap_or(0)
}

struct Stats {
    median: Duration,
    p99: Duration,
}

fn measure(iters: usize, mut f: impl FnMut()) -> Stats {
    for _ in 0..iters / 10 {
        f();
    }
    let mut times: Vec<Duration> = (0..iters)
        .map(|_| {
            let t = Instant::now();
            f();
            t.elapsed()
        })
        .collect();
    times.sort();
    Stats {
        median: times[iters / 2],
        p99: times[iters * 99 / 100],
    }
}

const TIME_REGRESSION: f64 = 3.0;
const MEMORY_REGRESSION: f64 = 2.0;

/// The tighter of the published target and `TIME_REGRESSION` x the reference result (both in
/// ms), scaled by the machine slowdown.
fn time_limit(target_ms: f64, baseline_ms: f64, slowdown: f64) -> Duration {
    Duration::from_secs_f64(target_ms.min(TIME_REGRESSION * baseline_ms) * slowdown / 1000.0)
}

/// The tighter of the published target and `MEMORY_REGRESSION` x the reference result.
fn memory_limit(target: f64, baseline: f64) -> f64 {
    target.min(MEMORY_REGRESSION * baseline)
}

fn report(name: &str, s: &Stats, budget: Duration) -> bool {
    let ok = s.median < budget;
    println!(
        "{:<62} median {:>8.3} ms   p99 {:>8.3} ms   limit {:>5.2} ms {}",
        name,
        ms(s.median),
        ms(s.p99),
        ms(budget),
        if ok { "ok" } else { "OVER" }
    );
    ok
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

#[derive(Deserialize)]
struct Sku {
    sku: String,
}

fn main() {
    // `cargo test --benches` runs this too; keep that quick.
    let quick = std::env::args().any(|a| a == "--test" || a == "--list");
    let iters = if quick { 5 } else { 2000 };
    let cat = catalog();
    let doc = document();
    let nodes = count(&serde_json::to_value(&doc).unwrap()["root"]);
    println!(
        "document: {nodes} nodes, {} bytes encoded\n",
        Encoder::new().document(&doc).unwrap().len()
    );
    let mut ok = true;
    // The budgets are for the reference machine (Apple M-series), where serializing the
    // document's plain `serde_json::Value` takes REFERENCE_SERDE_MS. Shared CI runners are
    // often 2-4x slower, so budgets scale by this machine's serde time (never below 1x).
    // A real encoder regression still fails: it slows the encoder relative to plain serde.
    const REFERENCE_SERDE_MS: f64 = 0.18;
    let value = serde_json::to_value(&doc).unwrap();
    let base = measure(iters, || {
        black_box(serde_json::to_vec(black_box(&value)).unwrap());
    });
    let slowdown = (ms(base.median) / REFERENCE_SERDE_MS).max(1.0);
    println!(
        "serde_json baseline: {:.3} ms (machine slowdown {slowdown:.2}x)\n",
        ms(base.median)
    );
    let scaled = |d: Duration| d.mul_f64(slowdown);

    let s = measure(iters, || {
        let mut e = Encoder::with_catalog(&cat)
            .version(15)
            .mode(Mode::Production)
            .logger(&Quiet);
        black_box(e.document(black_box(&doc)).unwrap());
    });
    ok &= report(
        "encode + version-check, 2,000 nodes (production, current client)",
        &s,
        time_limit(2.0, 0.28, slowdown),
    );

    let s = measure(iters, || {
        let mut e = Encoder::with_catalog(&cat)
            .version(5)
            .mode(Mode::Production)
            .logger(&Quiet);
        black_box(e.document(black_box(&doc)).unwrap());
    });
    ok &= report(
        "encode + version-check, 2,000 nodes (production, shop@5: strips)",
        &s,
        time_limit(2.0, 0.75, slowdown),
    );

    let s = measure(iters, || {
        black_box(Encoder::new().document(black_box(&doc)).unwrap());
    });
    report(
        "canonical encode only, 2,000 nodes (no catalog)",
        &s,
        scaled(Duration::from_millis(2)),
    );

    // ETags: the content hash of every view response without a version function.
    let body = Encoder::new().document(&doc).unwrap();
    let view = &body[..3000.min(body.len())];
    for (label, input) in [
        ("3 KB view", view.as_bytes()),
        ("full document", body.as_bytes()),
    ] {
        let x = measure(iters, || {
            black_box(viewdat::__private::etag_of(black_box(input)));
        });
        let h = measure(iters, || {
            use sha1::Digest;
            black_box(sha1::Sha1::digest(black_box(input)));
        });
        println!(
            "{:<62} xxh3-128 {:>8.4} ms   sha-1 {:>8.4} ms   ({:.0}x)",
            format!("ETag hash, {label} ({} bytes)", input.len()),
            ms(x.median),
            ms(h.median),
            h.median.as_secs_f64() / x.median.as_secs_f64().max(1e-9)
        );
    }

    let s = measure(iters / 4, || {
        let mut e = Encoder::with_catalog(&cat)
            .version(15)
            .mode(Mode::Development);
        black_box(e.document(black_box(&doc)).unwrap());
    });
    report(
        "encode + full schema validation, 2,000 nodes (development)",
        &s,
        scaled(Duration::from_millis(20)),
    );

    // Per-event overhead: the whole HTTP core minus the handler's own work.
    let rt = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let app = App::new(catalog())
        .mode(Mode::Production)
        .logger(Quiet)
        .view(
            "/cart",
            Route::new(|_ctx: Ctx| async { None::<Document> }).event(
                "cart.remove",
                |_ctx: Ctx, Sku { sku }: Sku| async move {
                    ops![
                        ops::remove(format!("item-{sku}")).if_exists().animate(true),
                        ops::replace(
                            Text::new("Total $33.00")
                                .id("cart-total")
                                .variant(TextStyle::Title),
                        ),
                        ToastShow::new("Removed"),
                    ] as Vec<Op>
                },
            ),
        )
        .build();
    let body = Bytes::from_static(br#"{"event":"cart.remove","args":{"sku":"mug"},"state":{}}"#);
    let request = || {
        http::Request::post("https://api.example.com/cart")
            .header("Viewdat-Protocol", "1.0")
            .header("Viewdat-Catalog", "shop@15")
            .header("Viewdat-Platform", "web")
            .header("Viewdat-Locale", "en-US")
            .header("Content-Type", "application/json")
            .header("Accept-Encoding", "br, gzip")
            .header(
                "Viewdat-Idempotency-Key",
                "6f1c0e1e-7c51-4d49-9e1f-0d1f6c3b0a11",
            )
            .body(body.clone())
            .unwrap()
    };
    let res = rt.block_on(app.handle(request()));
    assert_eq!(res.status(), 200, "{:?}", res.body());
    let res = rt.block_on(app.handle(request()));
    assert!(res.body().is_streaming() || res.status() == 200);
    let s = measure(iters * 5, || {
        black_box(rt.block_on(app.handle(request())));
    });
    ok &= report(
        "per-event overhead: parse, route, args, ctx, encode, respond",
        &s,
        time_limit(0.25, 0.004, slowdown),
    );

    println!();
    for gzip in [false, true] {
        ok &= stream_budgets(gzip, quick, slowdown);
    }

    if !quick && !ok {
        eprintln!("\nbudget regression");
        std::process::exit(1);
    }
}

// ── Stream tier ─────────────────────────────────────────────────────────────

fn stream_app(ping: Duration) -> AppHandle {
    use viewdat::{ChannelParams, Dimension, SectionDef, StreamOptions};
    App::new(catalog())
        .mode(Mode::Production)
        .logger(Quiet)
        .stream(StreamOptions::new().ping_interval(ping))
        .channel("*", |_ctx: Ctx, _p: ChannelParams| async { true })
        .section(
            "orderStatus",
            SectionDef::new(|_ctx: Ctx, p: serde_json::Value| async move {
                Ok::<_, viewdat::Error>(
                    Text::new(format!("Order {} is {}", p["id"], p["status"])).id("order-status"),
                )
            })
            .varies([Dimension::Locale, Dimension::Timezone]),
        )
        .build()
}

fn open(
    rt: &tokio::runtime::Runtime,
    app: &AppHandle,
    channels: &str,
    gzip: bool,
) -> viewdat::http::Body {
    let mut b = http::Request::get(format!("/_viewdat/stream?channels={channels}"))
        .header("Viewdat-Locale", "en-US")
        .header("Viewdat-Timezone", "Europe/Paris");
    if gzip {
        b = b.header("Accept-Encoding", "gzip");
    }
    rt.block_on(app.handle(b.body(Bytes::new()).unwrap()))
        .into_body()
}

/// Reads whatever a body has ready without waiting.
fn drain(body: &mut viewdat::http::Body) -> usize {
    use futures::{FutureExt, StreamExt};
    let mut n = 0;
    while let Some(Some(c)) = body.next().now_or_never() {
        n += c.len();
    }
    n
}

fn stream_budgets(gzip: bool, quick: bool, slowdown: f64) -> bool {
    use futures::StreamExt;
    let label = if gzip { "gzip" } else { "uncompressed" };
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    let _guard = rt.enter();
    let mut ok = true;

    // Idle memory: connections on two channels each that received a batch, after the ping
    // cycle made them forget their compression history. Live heap bytes per connection, the SDK's own.
    let n = if quick { 20 } else { 2000 };
    let app = stream_app(Duration::from_millis(60));
    rt.block_on(app.publish("warm", vec![viewdat::ops::update("x").prop("n", 0)]))
        .unwrap();
    let before = LIVE.load(std::sync::atomic::Ordering::SeqCst);
    let mut bodies: Vec<_> = (0..n)
        .map(|i| open(&rt, &app, &format!("a%2F{},b%2F{}", i % 50, i % 7), gzip))
        .collect();
    rt.block_on(tokio::time::sleep(Duration::from_millis(30)));
    for i in 0..50 {
        rt.block_on(app.publish(
            format!("a/{i}"),
            vec![viewdat::ops::update("s").prop("n", 1)],
        ))
        .unwrap();
    }
    rt.block_on(tokio::time::sleep(Duration::from_millis(30)));
    bodies.iter_mut().for_each(|b| {
        drain(b);
    });
    // Two ping cycles: idle connections forget their history (and get pinged).
    rt.block_on(tokio::time::sleep(Duration::from_millis(200)));
    bodies.iter_mut().for_each(|b| {
        drain(b);
    });
    let m = app.stream_metrics();
    let after = LIVE.load(std::sync::atomic::Ordering::SeqCst);
    let per = (after.saturating_sub(before)) as f64 / n as f64 / 1024.0;
    let limit = memory_limit(50.0, if gzip { 3.7 } else { 3.1 });
    let pass = per < limit;
    println!(
        "{:<62} {per:>6.1} KB per connection ({} histories) limit {limit:.1} KB {}",
        format!("idle memory, {n} connections on 2 channels ({label})"),
        m.histories,
        if pass { "ok" } else { "OVER" }
    );
    ok &= pass;
    app.drain_streams();
    drop(bodies);
    drop(app);
    // Let the closed connections' tasks finish.
    rt.block_on(tokio::time::sleep(Duration::from_millis(100)));

    // Publish to delivery: 5,000 subscribers in one variant, 20 publishes of a section reference;
    // the latency of each subscriber's read after publish is called.
    let (subs, publishes) = if quick { (50, 2) } else { (5000, 20) };
    let app = stream_app(Duration::from_secs(600));
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(u64, std::time::Instant)>();
    for _ in 0..subs {
        let mut body = open(&rt, &app, "order%2F1", gzip);
        let tx = tx.clone();
        rt.spawn(async move {
            // Each chunk after the initial ones is one message: report when it arrived.
            let mut n = 0u64;
            while body.next().await.is_some() {
                n += 1;
                let _ = tx.send((n, std::time::Instant::now()));
            }
        });
    }
    // Wait for every hello and baseline (2 or 3 chunks per connection).
    let initial = if gzip { 3 } else { 2 };
    let mut seen = 0;
    while seen < subs * initial {
        rt.block_on(rx.recv()).unwrap();
        seen += 1;
    }
    let mut lat = Vec::with_capacity(subs * publishes);
    for i in 0..publishes {
        let start = std::time::Instant::now();
        let op = viewdat::ops::replace(
            viewdat::section(
                "orderStatus",
                json!({ "id": 881, "status": format!("step {i}") }),
            )
            .with_id("order-status"),
        );
        rt.block_on(app.publish("order/1", vec![op])).unwrap();
        for _ in 0..subs {
            let (_, at) = rt.block_on(rx.recv()).unwrap();
            lat.push(at.duration_since(start));
        }
    }
    lat.sort();
    let m = app.stream_metrics();
    assert_eq!(m.renders, publishes as u64, "one render per publish");
    let p99 = lat[lat.len() * 99 / 100];
    let budget = time_limit(250.0, 6.0, slowdown);
    let pass = p99 < budget;
    println!(
        "{:<62} median {:>8.3} ms   p99 {:>8.3} ms   limit {:>5.0} ms {}",
        format!("publish to delivery, {subs} subscribers, one variant ({label})"),
        ms(lat[lat.len() / 2]),
        ms(p99),
        ms(budget),
        if pass { "ok" } else { "OVER" }
    );
    ok &= pass;
    app.drain_streams();
    drop(app);
    rt.block_on(tokio::time::sleep(Duration::from_millis(100)));

    ok
}
