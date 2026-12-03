//! The cross-SDK interop app (scripts/interop): Redis backend, one channel pattern, one section, one sealed event.
//! Env: PORT, REDIS_URL, PREFIX, SECRET, CATALOG (the exported catalog JSON). Not part of the public API.
#[cfg(all(feature = "redis", feature = "axum", feature = "sealing"))]
mod app {
    use axum::{Router, extract::RawQuery, routing::get, routing::post};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use viewdat::{
        App, Catalog, ChannelParams, Ctx, Dimension, Document, Error, Mode, RedisBackend, Route,
        SectionDef, StreamOptions, node, ops, sealed, section, server,
    };

    static RENDERS: AtomicUsize = AtomicUsize::new(0);

    fn env(name: &str) -> String {
        std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set"))
    }

    pub async fn run() {
        let backend = RedisBackend::connect(&env("REDIS_URL"), env("PREFIX"))
            .await
            .unwrap();
        let mut app =
            App::new(Catalog::from_file(env("CATALOG")).unwrap())
                .mode(Mode::Production)
                .auth(|ctx: Ctx| async move {
                    Ok(ctx.header("authorization").unwrap_or("anon").to_owned())
                })
                .seal_keys([("k1", env("SECRET"))])
                .stream(StreamOptions::new().backend(backend))
                .channel("room/:id", |_c: Ctx, _p: ChannelParams| async { true })
                .section(
                    "greeting",
                    SectionDef::new(|_ctx: Ctx| async {
                        RENDERS.fetch_add(1, Ordering::SeqCst);
                        Ok::<_, Error>(node("Text").with_prop("text", "hello"))
                    })
                    .varies([Dimension::Locale]),
                );
        // The same sealed button on `/` and on a percent-encoded, non-ASCII route (`/caf%C3%A9`, routed as `/café`).
        for path in ["/", "/café"] {
            app = app.view(
                path,
                Route::new(|_ctx: Ctx| async {
                    let buy = server("item.buy")
                        .args(json!({ "sku": "A", "qty": 2 }))
                        .seal();
                    Document::new(
                        node("Stack").with_id("root").with_child(
                            node("Button")
                                .with_id("buy")
                                .with_prop("label", "Buy")
                                .with_on("press", buy),
                        ),
                    )
                })
                .event(
                    "item.buy",
                    sealed(|ctx: Ctx| async move {
                        vec![ops::set_state(json!({ "bought": ctx.args_value()["sku"] }))]
                    }),
                ),
            );
        }
        let app = app.build();

        let publisher = app.clone();
        let router = Router::new()
            .route(
                "/_interop/renders",
                get(|| async { format!("{{\"renders\":{}}}", RENDERS.load(Ordering::SeqCst)) }),
            )
            .route(
                "/_interop/publish",
                post(move |RawQuery(q): RawQuery| async move {
                    let q = q.unwrap_or_default();
                    let get = |k: &str| {
                        q.split('&')
                            .find_map(|kv| kv.strip_prefix(&format!("{k}=")))
                            .unwrap_or_default()
                            .to_owned()
                    };
                    let batch = viewdat::ops![
                        ops::set_state(json!({ "n": get("n").parse::<u64>().unwrap() })),
                        ops::replace(section("greeting", ()).with_id("greeting")),
                    ];
                    format!(
                        "{{\"seq\":{}}}",
                        publisher.publish(get("channel"), batch).await.unwrap()
                    )
                }),
            )
            .fallback_service(app.into_service());
        let listener =
            tokio::net::TcpListener::bind(("127.0.0.1", env("PORT").parse::<u16>().unwrap()))
                .await
                .unwrap();
        axum::serve(listener, router).await.unwrap();
    }
}

#[cfg(all(feature = "redis", feature = "axum", feature = "sealing"))]
#[tokio::main]
async fn main() {
    app::run().await
}

#[cfg(not(all(feature = "redis", feature = "axum", feature = "sealing")))]
fn main() {
    eprintln!("build with --features redis,axum (and sealing, a default feature)");
}
