//! The Rust stream-tier bench server: the real SDK on axum, the same shape as servers/ts.mjs.
//!
//!     PORT=8803 target/release/viewdat-bench-server
//!
//! An open channel pattern, a section that varies on locale and time zone, and two bench-only
//! routes under /__bench/ (POST publish, GET stats). The channel backend is the SDK's in-process
//! MemoryBackend. The runtime is tokio's default: one worker thread per core.

use axum::Router;
use axum::extract::{RawQuery, State};
use axum::routing::{get, post};
use serde::Deserialize;
use viewdat::{
    App, AppHandle, Catalog, ChannelParams, Ctx, Dimension, Document, Element, SectionDef, json,
    node, ops, section,
};

#[derive(Deserialize)]
struct Params {
    n: u64,
}

async fn status_section(ctx: Ctx, p: Params) -> viewdat::Result<Element> {
    let locale = ctx.client().locale().unwrap_or_default().to_owned();
    Ok(node("Text").with_prop("text", format!("{locale}: shipped #{}", p.n)))
}

async fn home(_ctx: Ctx) -> viewdat::Result<Document> {
    Ok(Document::new(
        node("Screen")
            .with_id("root")
            .with_prop("title", "Bench")
            .with_child(node("Text").with_prop("text", "recovery refresh target")),
    ))
}

fn query(q: &Option<String>, key: &str) -> Option<String> {
    q.as_deref()?
        .split('&')
        .find_map(|kv| kv.strip_prefix(key)?.strip_prefix('='))
        .map(|v| v.replace("%2F", "/").replace("%2f", "/"))
}

async fn publish(State(app): State<AppHandle>, RawQuery(q): RawQuery) -> String {
    let channel = query(&q, "channel").unwrap_or_default();
    let n: u64 = query(&q, "n").and_then(|n| n.parse().ok()).unwrap_or(0);
    let one = |ch: String, n: u64| {
        let app = app.clone();
        async move {
            app.publish(
                ch,
                vec![ops::replace(
                    section("bench.status", json!({ "n": n })).with_id("status"),
                )],
            )
            .await
            .unwrap_or(0)
        }
    };
    // With count: one publish to each of `{channel}0` … `{channel}{count - 1}`, each its own message (per-user channels).
    let seq = match query(&q, "count").and_then(|c| c.parse::<u64>().ok()) {
        None => one(channel, n).await,
        Some(count) => {
            let all: Vec<_> = (0..count)
                .map(|i| tokio::spawn(one(format!("{channel}{i}"), n * 1_000_003 + i)))
                .collect();
            let mut first = None;
            for h in all {
                let seq = h.await.unwrap_or(0);
                first.get_or_insert(seq);
            }
            first.unwrap_or(0)
        }
    };
    json!({ "seq": seq }).to_string()
}

async fn stats(State(app): State<AppHandle>) -> String {
    let m = app.stream_metrics();
    json!({ "stream": {
        "connections": m.connections, "channels": m.channels, "connects": m.connects,
        "reconnects": m.reconnects, "replay_hits": m.replay_hits, "replay_misses": m.replay_misses,
        "deliveries": m.deliveries, "renders": m.renders, "refused": m.refused,
    } })
    .to_string()
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT")
        .expect("PORT")
        .parse()
        .expect("PORT is a number");
    let catalog = Catalog::from_json(include_str!("../../../../../examples/catalog/catalog.json"))
        .expect("catalog");
    let app = App::new(catalog)
        .channel("bench/:id", |_ctx: Ctx, _p: ChannelParams| async move {
            Ok::<_, viewdat::Error>(true)
        })
        .section(
            "bench.status",
            SectionDef::new(status_section).varies([Dimension::Locale, Dimension::Timezone]),
        )
        .view("/", home)
        .build();
    let router = Router::new()
        .route("/__bench/publish", post(publish))
        .route("/__bench/stats", get(stats))
        .with_state(app.clone())
        .merge(app.clone().into_router());
    let socket = tokio::net::TcpSocket::new_v4().expect("socket");
    socket.set_reuseaddr(true).expect("reuseaddr");
    socket.bind(([127, 0, 0, 1], port).into()).expect("bind");
    let listener = socket.listen(4096).expect("listen");
    println!("ready {port}");
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            app.drain_streams();
        })
        .await
        .expect("serve");
}
