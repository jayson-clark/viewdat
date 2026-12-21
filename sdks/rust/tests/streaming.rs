//! Progressive documents and live channels beyond the conformance fixtures:
//! framing, cancellation, compression, disconnects, slow clients, the
//! subscription-change endpoint, single-flight fan-out, and the backend.

mod support;

use bytes::Bytes;
use futures::StreamExt;
use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use support::{Lines, shop_catalog};
use viewdat::http::Body;
use viewdat::{
    App, AppHandle, ChannelBackend, ChannelParams, Ctx, Dimension, Document, Error, MemoryBackend,
    Mode, Route, SectionDef, StreamOptions, defer, json, node, ops, section,
};

const NDJSON: &str = "application/vnd.viewdat+ndjson, application/vnd.viewdat+json;q=0.9";

fn base(mode: Mode) -> (App, Lines) {
    let lines = Lines::default();
    let app = App::new(shop_catalog())
        .mode(mode)
        .logger(lines.clone())
        .auth(|ctx: Ctx| async move {
            match ctx.header("authorization") {
                Some("nobody") => Err(Error::unauthorized()),
                Some(u) => Ok(u.to_owned()),
                None => Ok("u1".to_owned()),
            }
        });
    (app, lines)
}

fn text(t: &str) -> viewdat::Element {
    node("Text").with_prop("text", t)
}

async fn send(app: &AppHandle, req: http::Request<Bytes>) -> http::Response<Body> {
    app.handle(req).await
}

fn get(path: &str) -> http::request::Builder {
    http::Request::get(path)
}

async fn collect(body: Body) -> Vec<Bytes> {
    body.collect::<Vec<_>>().await
}

fn json_of(res: http::Response<Body>) -> (u16, Value) {
    let status = res.status().as_u16();
    let b = res.into_body().into_bytes().expect("a complete body");
    (status, serde_json::from_slice(&b).unwrap_or(Value::Null))
}

// ── Progressive documents ───────────────────────────────────────────────────

fn progressive_app(cancelled: Arc<AtomicBool>) -> AppHandle {
    let (app, _) = base(Mode::Development);
    app.view(
        "/home",
        Route::new(move |_ctx: Ctx| {
            let cancelled = cancelled.clone();
            async move {
                struct Guard(Arc<AtomicBool>);
                impl Drop for Guard {
                    fn drop(&mut self) {
                        self.0.store(true, Ordering::SeqCst);
                    }
                }
                Document::new(
                    node("Stack")
                        .with_id("root")
                        .with_child(text("Hi").with_id("hdr"))
                        .with_child(defer("recs", text("..."), async move {
                            let _g = Guard(cancelled);
                            tokio::time::sleep(Duration::from_millis(40)).await;
                            Ok(text("Recs ".repeat(400).as_str()))
                        })),
                )
            }
        }),
    )
    .view(
        "/versioned",
        Route::new(|_ctx: Ctx| async move {
            Document::new(node("Stack").with_id("root").with_child(defer(
                "p",
                text("..."),
                async { Ok(text("P")) },
            )))
        })
        .version(|_ctx: Ctx| async { "v1" }),
    )
    .build()
}

#[tokio::test(start_paused = true)]
async fn progressive_responses_stream_ndjson_with_deferred_and_no_content_hash_etag() {
    let app = progressive_app(Arc::default());
    let res = send(
        &app,
        get("/home")
            .header("Accept", NDJSON)
            .body(Bytes::new())
            .unwrap(),
    )
    .await;
    assert_eq!(res.status(), 200);
    assert_eq!(
        res.headers()["content-type"],
        "application/vnd.viewdat+ndjson"
    );
    assert!(res.headers().get("etag").is_none());
    let chunks = collect(res.into_body()).await;
    assert_eq!(chunks.len(), 2, "one chunk per line");
    let first: Value = serde_json::from_slice(&chunks[0]).unwrap();
    assert_eq!(first["deferred"], json!(["recs"]));
    assert!(chunks.iter().all(|c| c.ends_with(b"\n")));

    // Plain JSON clients get everything inline, with a content-hash ETag.
    let res = send(&app, get("/home").body(Bytes::new()).unwrap()).await;
    assert!(res.headers().get("etag").is_some());
    let (_, doc) = json_of(res);
    assert_eq!(doc["root"]["children"][1]["id"], "recs");
}

#[tokio::test(start_paused = true)]
async fn a_version_function_gives_progressive_responses_an_etag_and_answers_304_before_rendering() {
    let app = progressive_app(Arc::default());
    let res = send(
        &app,
        get("/versioned")
            .header("Accept", NDJSON)
            .body(Bytes::new())
            .unwrap(),
    )
    .await;
    let etag = res.headers()["etag"].to_str().unwrap().to_owned();
    assert_eq!(
        res.headers()["content-type"],
        "application/vnd.viewdat+ndjson"
    );
    let res = send(
        &app,
        get("/versioned")
            .header("Accept", NDJSON)
            .header("If-None-Match", &etag)
            .body(Bytes::new())
            .unwrap(),
    )
    .await;
    assert_eq!(res.status(), 304);
}

#[tokio::test(start_paused = true)]
async fn dropping_the_body_cancels_deferred_renders() {
    let cancelled = Arc::new(AtomicBool::new(false));
    let app = progressive_app(cancelled.clone());
    let res = send(
        &app,
        get("/home")
            .header("Accept", NDJSON)
            .body(Bytes::new())
            .unwrap(),
    )
    .await;
    let mut body = res.into_body();
    let _first = body.next().await.unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    assert!(!cancelled.load(Ordering::SeqCst));
    drop(body); // the client went away
    tokio::time::sleep(Duration::from_millis(5)).await;
    assert!(
        cancelled.load(Ordering::SeqCst),
        "the render's future was dropped"
    );
}

#[cfg(feature = "compression")]
#[tokio::test(start_paused = true)]
async fn ndjson_is_compressed_and_flushed_after_every_line() {
    for encoding in ["gzip", "br"] {
        let app = progressive_app(Arc::default());
        let res = send(
            &app,
            get("/home")
                .header("Accept", NDJSON)
                .header("Accept-Encoding", encoding)
                .body(Bytes::new())
                .unwrap(),
        )
        .await;
        let want = if encoding == "br" { "br" } else { "gzip" };
        assert_eq!(res.headers()["content-encoding"], want);
        let chunks = collect(res.into_body()).await;
        // Each chunk decodes on arrival: the bytes so far always hold whole lines.
        let mut all = Vec::new();
        let mut lines_seen = 0;
        for c in &chunks {
            all.extend_from_slice(c);
            let text = decode_prefix(encoding, &all);
            if !text.is_empty() {
                assert!(text.ends_with('\n'), "{encoding}: a chunk ended mid-line");
                lines_seen = text.lines().count();
            }
        }
        assert_eq!(lines_seen, 2, "{encoding}");
    }
}

/// Decodes as much of a (possibly unfinished) gzip or brotli stream as possible.
#[cfg(feature = "compression")]
fn decode_prefix(encoding: &str, bytes: &[u8]) -> String {
    use std::io::Read;
    let mut out = Vec::new();
    if encoding == "gzip" {
        let mut d = flate2::Decompress::new(false);
        let mut buf = vec![0u8; 1 << 20];
        let _ = d.decompress(&bytes[10..], &mut buf, flate2::FlushDecompress::Sync);
        out.extend_from_slice(&buf[..d.total_out() as usize]);
    } else {
        let mut r = brotli::Decompressor::new(bytes, 4096);
        let mut buf = [0u8; 4096];
        while let Ok(n) = r.read(&mut buf) {
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tokio::test(start_paused = true)]
async fn defers_are_awaited_inline_in_event_responses_and_time_out_per_defer() {
    let (app, lines) = base(Mode::Production);
    let app = app
        .view(
            "/x",
            support::blank().event("x.go", |_ctx: Ctx| async move {
                vec![
                    ops::replace(defer("a", text("..."), async { Ok(text("A")) })),
                    ops::replace(
                        defer("b", text("..."), async {
                            std::future::pending::<()>().await;
                            Ok(text("never"))
                        })
                        .with_timeout(Duration::from_millis(20))
                        .with_fallback(text("late")),
                    ),
                ]
            }),
        )
        .build();
    let ops = app.test().event("/x", "x.go").await.unwrap();
    assert_eq!(
        ops[0]["node"],
        json!({ "type": "Text", "id": "a", "props": { "text": "A" } })
    );
    assert_eq!(ops[1]["node"]["props"]["text"], "late");
    assert!(
        lines.joined().contains("timed out after 20 ms"),
        "{}",
        lines.joined()
    );
}

#[tokio::test(start_paused = true)]
async fn test_progressive_returns_every_line() {
    let app = progressive_app(Arc::default());
    let r = app.test().progressive("/home").await.unwrap();
    assert_eq!(r.content_type, "application/vnd.viewdat+ndjson");
    assert_eq!(r.lines.len(), 2);
    assert_eq!(r.lines[1]["ops"][0]["id"], "recs");
}

// ── Stream connections ──────────────────────────────────────────────────────

fn stream_app(options: StreamOptions) -> (App, Lines, MemoryBackend) {
    let backend = MemoryBackend::new();
    let (app, lines) = base(Mode::Development);
    let app = app
        .stream(options.backend(backend.clone()))
        .channel("order/:id", |ctx: Ctx, p: ChannelParams| async move {
            Ok::<_, Error>(ctx.user::<String>()? != "eve" && &p["id"] != "secret")
        })
        .section(
            "status",
            SectionDef::new(|ctx: Ctx| async move {
                Ok::<_, Error>(text(&format!(
                    "Shipped ({})",
                    ctx.client().locale().unwrap_or_default()
                )))
            })
            .varies([Dimension::Locale]),
        );
    (app, lines, backend)
}

/// Opens a stream through the HTTP core and returns the response.
async fn connect(app: &AppHandle, query: &str, headers: &[(&str, &str)]) -> http::Response<Body> {
    let mut b = get(&format!("/_viewdat/stream{query}")).header("Accept", "text/event-stream");
    for (k, v) in headers {
        b = b.header(*k, *v);
    }
    send(app, b.body(Bytes::new()).unwrap()).await
}

/// Reads SSE text until it contains `n` blank-line-terminated blocks (or a second passes).
async fn read_blocks(body: &mut Body, text: &mut String, n: usize) {
    let end = tokio::time::Instant::now() + Duration::from_secs(1);
    while text.matches("\n\n").count() < n {
        match tokio::time::timeout_at(end, body.next()).await {
            Ok(Some(c)) => text.push_str(std::str::from_utf8(&c).unwrap()),
            _ => break,
        }
    }
}

#[tokio::test(start_paused = true)]
async fn without_channels_the_stream_endpoint_is_404() {
    let (app, _) = base(Mode::Development);
    let app = app.build();
    let (status, _) = json_of(connect(&app, "", &[]).await);
    assert_eq!(status, 404);
}

#[tokio::test(start_paused = true)]
async fn frames_exactly_retry_hello_then_one_message_per_channel() {
    let (app, _, _) = stream_app(StreamOptions::new().recovery_window(Duration::from_millis(5000)));
    let app = app.build();
    app.publish("order/1", vec![ops::update("s").prop("n", 1)])
        .await
        .unwrap();
    let res = connect(&app, "?channels=order%2F1,order%2Fsecret", &[]).await;
    assert_eq!(res.headers()["content-type"], "text/event-stream");
    assert_eq!(res.headers()["cache-control"], "no-store");
    assert_eq!(res.headers()["x-accel-buffering"], "no");
    let mut body = res.into_body();
    let mut text = String::new();
    read_blocks(&mut body, &mut text, 3).await;
    assert_eq!(
        text,
        "retry: 1000\ndata: {\"recoveryWindow\":5000}\n\n\
         data: {\"channel\":\"order/1\",\"seq\":1,\"ops\":[],\"age\":0}\n\n\
         data: {\"channel\":\"order/secret\",\"error\":{\"code\":\"forbidden\"}}\n\n"
    );
    assert!(!text.contains("event:") && !text.contains("id:"));
}

#[tokio::test(start_paused = true)]
async fn authenticates_before_the_response_starts_and_rejects_bad_channel_encoding() {
    let (app, _, _) = stream_app(StreamOptions::new());
    let app = app.build();
    let (status, body) =
        json_of(connect(&app, "?channels=a", &[("Authorization", "nobody")]).await);
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (401, Some("unauthorized"))
    );
    let (status, body) = json_of(connect(&app, "?channels=%E0%A4%A", &[]).await);
    assert_eq!(
        (status, body["error"]["code"].as_str()),
        (400, Some("invalid_request"))
    );
    let res = send(
        &app,
        http::Request::post("/_viewdat/stream")
            .body(Bytes::new())
            .unwrap(),
    )
    .await;
    assert_eq!(res.status(), 405);
    assert_eq!(res.headers()["allow"], "GET");
}

#[tokio::test(start_paused = true)]
async fn disconnecting_releases_the_connection_its_channels_and_the_backend_listeners() {
    let (app, _, backend) = stream_app(StreamOptions::new());
    let app = app.build();
    let s = app
        .test()
        .stream()
        .channels(["order/1", "order/2"])
        .await
        .unwrap();
    s.take(2).await;
    let m = app.stream_metrics();
    assert_eq!((m.connections, m.channels), (1, 2));
    let stats = backend.stats();
    assert_eq!((stats.listeners,), (2,));
    s.close();
    tokio::time::sleep(Duration::from_millis(10)).await;
    let m = app.stream_metrics();
    assert_eq!((m.connections, m.channels), (0, 0));
    let stats = backend.stats();
    assert_eq!((stats.listeners,), (0,));
}

#[tokio::test(start_paused = true)]
async fn closes_a_connection_whose_client_stops_reading() {
    let (app, lines, _) = stream_app(StreamOptions::new().max_buffered_bytes(64 * 1024));
    let app = app.build();
    let res = connect(&app, "?channels=order%2F1", &[]).await;
    let mut body = res.into_body(); // never read until the end
    tokio::time::sleep(Duration::from_millis(10)).await;
    let big = "x".repeat(8 * 1024);
    for i in 0..20 {
        app.publish(
            "order/1",
            vec![ops::update("s").prop("n", i).prop("pad", big.as_str())],
        )
        .await
        .unwrap();
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
    let m = app.stream_metrics();
    assert_eq!((m.slow_closed, m.connections), (1, 0));
    assert!(lines.joined().contains("the client stopped reading"));
    // The queued bytes were dropped, so the body ends at once.
    let mut n = 0;
    while tokio::time::timeout(Duration::from_secs(1), body.next())
        .await
        .expect("the body ends")
        .is_some()
    {
        n += 1;
    }
    assert_eq!(n, 0);
}

#[tokio::test(start_paused = true)]
async fn close_streams_ends_every_body() {
    let (app, _, _) = stream_app(StreamOptions::new());
    let app = app.build();
    let s = app.test().stream().channels(["order/1"]).await.unwrap();
    s.next().await;
    app.drain_streams();
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert!(s.ended());
    assert_eq!(app.stream_metrics().connections, 0);
}

#[tokio::test(start_paused = true)]
async fn pings_idle_connections() {
    let (app, _, _) = stream_app(StreamOptions::new().ping_interval(Duration::from_millis(30)));
    let app = app.build();
    let res = connect(&app, "", &[]).await;
    let mut body = res.into_body();
    let mut text = String::new();
    read_blocks(&mut body, &mut text, 2).await;
    assert!(text.ends_with(": ping\n\n"), "{text}");
}

#[cfg(feature = "compression")]
#[tokio::test(start_paused = true)]
async fn gzip_decodes_per_message_and_survives_forgetting_its_history_when_idle() {
    let (app, _, _) = stream_app(StreamOptions::new().ping_interval(Duration::from_millis(40)));
    let app = app.build();
    let res = connect(
        &app,
        "?channels=order%2F1",
        &[("Accept-Encoding", "gzip, br")],
    )
    .await;
    assert_eq!(res.headers()["content-encoding"], "gzip");
    let mut body = res.into_body();
    let mut all = Vec::new();
    let mut d = flate2::Decompress::new(false);
    let mut out = vec![0u8; 1 << 16];
    let mut text = String::new();
    let mut pull = |all: &mut Vec<u8>, chunk: &[u8], text: &mut String| {
        all.extend_from_slice(chunk);
        let start = if all.len() == chunk.len() { 10 } else { 0 };
        let before = d.total_out();
        d.decompress(&chunk[start..], &mut out, flate2::FlushDecompress::Sync)
            .unwrap();
        text.push_str(std::str::from_utf8(&out[..(d.total_out() - before) as usize]).unwrap());
    };
    // Each message decodes as soon as its bytes arrive.
    while text.matches("\n\n").count() < 2 {
        let c = body.next().await.unwrap();
        pull(&mut all, &c, &mut text);
    }
    assert!(text.ends_with("\"seq\":0,\"ops\":[]}\n\n"), "{text}");
    app.publish("order/1", vec![ops::update("s").prop("n", 1)])
        .await
        .unwrap();
    let c = body.next().await.unwrap();
    pull(&mut all, &c, &mut text);
    assert!(
        text.ends_with(
            "\"seq\":1,\"ops\":[{\"op\":\"update\",\"id\":\"s\",\"props\":{\"n\":1}}]}\n\n"
        ),
        "{text}"
    );
    assert_eq!(app.stream_metrics().histories, 1);
    // Idle: the ping cycle forgets the history (the ping goes out as a standalone segment); later segments continue the same gzip stream.
    let c = body.next().await.unwrap();
    pull(&mut all, &c, &mut text);
    assert!(text.ends_with(": ping\n\n"));
    assert_eq!(app.stream_metrics().histories, 0);
    app.publish("order/1", vec![ops::update("s").prop("n", 2)])
        .await
        .unwrap();
    let c = body.next().await.unwrap();
    pull(&mut all, &c, &mut text);
    assert!(text.ends_with("\"n\":2}}]}\n\n"));
    app.drain_streams();
    while let Some(c) = body.next().await {
        all.extend_from_slice(&c);
    }
    // The whole body is one valid gzip member, CRC and size included.
    use std::io::Read;
    let mut whole = String::new();
    flate2::read::GzDecoder::new(&all[..])
        .read_to_string(&mut whole)
        .unwrap();
    assert_eq!(whole, text);
}

#[cfg(feature = "compression")]
#[tokio::test(start_paused = true)]
async fn gzip_subscribers_get_the_same_bytes_for_a_published_batch_and_each_stream_is_valid() {
    let (app, _, _) = stream_app(StreamOptions::new());
    let app = app.build();
    let mut bodies = Vec::new();
    for _ in 0..3 {
        let res = connect(&app, "?channels=order%2F1", &[("Accept-Encoding", "gzip")]).await;
        bodies.push(res.into_body());
    }
    let mut chunks: Vec<Vec<Bytes>> = vec![Vec::new(); 3];
    // The header, the hello, and the initial message.
    for (body, got) in bodies.iter_mut().zip(&mut chunks) {
        for _ in 0..3 {
            got.push(body.next().await.unwrap());
        }
    }
    for n in 1..=2 {
        app.publish("order/1", vec![ops::update("s").prop("n", n)])
            .await
            .unwrap();
        for (body, got) in bodies.iter_mut().zip(&mut chunks) {
            got.push(body.next().await.unwrap());
        }
    }
    let published: Vec<Vec<u8>> = chunks.iter().map(|c| c[3..].concat()).collect();
    assert!(published[0].len() > 2);
    assert_eq!(published[0], published[1]);
    assert_eq!(published[0], published[2]);
    app.drain_streams();
    for (body, got) in bodies.iter_mut().zip(&mut chunks) {
        while let Some(c) = body.next().await {
            got.push(c);
        }
    }
    for got in &chunks {
        // One valid gzip member, CRC and length included.
        use std::io::Read;
        let mut text = String::new();
        flate2::read::GzDecoder::new(&got.concat()[..])
            .read_to_string(&mut text)
            .unwrap();
        assert!(
            text.ends_with(
                "\"seq\":2,\"ops\":[{\"op\":\"update\",\"id\":\"s\",\"props\":{\"n\":2}}]}\n\n"
            ),
            "{text}"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn single_flights_renders_across_instances_sharing_a_backend() {
    let backend = MemoryBackend::new();
    let renders = Arc::new(AtomicUsize::new(0));
    let make = |renders: Arc<AtomicUsize>| {
        let (app, _) = base(Mode::Production);
        app.stream(StreamOptions::new().backend(backend.clone()))
            .channel("*", |_ctx: Ctx, _p: ChannelParams| async { true })
            .section(
                "status",
                SectionDef::new(move |_ctx: Ctx| {
                    let renders = renders.clone();
                    async move {
                        renders.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        Ok::<_, Error>(text("Shipped"))
                    }
                })
                .varies([Dimension::Locale]),
            )
            .build()
    };
    let (a, b) = (make(renders.clone()), make(renders.clone()));
    let sa = a
        .test()
        .stream()
        .channels(["o"])
        .locale("en")
        .await
        .unwrap();
    let sb = b
        .test()
        .stream()
        .channels(["o"])
        .locale("en")
        .await
        .unwrap();
    sa.next().await;
    sb.next().await;
    a.publish("o", vec![ops::replace(section("status", ()).with_id("s"))])
        .await
        .unwrap();
    for s in [&sa, &sb] {
        assert_eq!(s.next().await["ops"][0]["node"]["props"]["text"], "Shipped");
    }
    assert_eq!(renders.load(Ordering::SeqCst), 1, "one render for the tier");
    assert_eq!(a.stream_metrics().renders + b.stream_metrics().renders, 1);
    // A `root` op's node is expanded per tier like `replace`'s; `null` passes through.
    a.publish(
        "o",
        viewdat::ops![ops::root(section("status", ())), ops::empty_root()],
    )
    .await
    .unwrap();
    for s in [&sa, &sb] {
        let batch = s.next().await;
        assert_eq!(batch["ops"][0]["op"], "root");
        assert_eq!(batch["ops"][0]["node"]["props"]["text"], "Shipped");
        assert_eq!(
            batch["ops"][1],
            serde_json::json!({ "op": "root", "node": null })
        );
    }
}

#[tokio::test(start_paused = true)]
async fn renders_once_per_variant_and_shares_the_bytes() {
    let renders = Arc::new(AtomicUsize::new(0));
    let r = renders.clone();
    let delivered = Arc::new(std::sync::Mutex::new(Vec::new()));
    let d = delivered.clone();
    let (app, _, _) =
        stream_app(StreamOptions::new().on_delivered(move |i| d.lock().unwrap().push(i.clone())));
    let app = app
        .section(
            "counted",
            SectionDef::new(move |ctx: Ctx| {
                r.fetch_add(1, Ordering::SeqCst);
                async move { Ok::<_, Error>(text(ctx.client().locale().unwrap_or("-"))) }
            })
            .varies([Dimension::Locale]),
        )
        .build();
    let mut streams = Vec::new();
    for i in 0..300 {
        let locale = ["en", "fr", "de"][i % 3];
        let s = app
            .test()
            .stream()
            .channels(["order/7"])
            .locale(locale)
            .user(format!("u{i}"))
            .await
            .unwrap();
        streams.push((locale, s));
    }
    for (_, s) in &streams {
        s.next().await;
    }
    app.publish(
        "order/7",
        vec![ops::replace(section("counted", ()).with_id("c"))],
    )
    .await
    .unwrap();
    for (locale, s) in &streams {
        assert_eq!(s.next().await["ops"][0]["node"]["props"]["text"], *locale);
    }
    assert_eq!(renders.load(Ordering::SeqCst), 3);
    let info = delivered.lock().unwrap()[0].clone();
    assert_eq!((info.renders, info.variants, info.subscribers), (3, 3, 300));
}

#[tokio::test(start_paused = true)]
async fn a_nested_section_varying_on_more_splits_the_group_and_widens_later_publishes() {
    let renders = Arc::new(AtomicUsize::new(0));
    let r = renders.clone();
    let (app, lines, _) = stream_app(StreamOptions::new());
    let app = app
        .section(
            "outer",
            SectionDef::new(move |ctx: Ctx| {
                r.fetch_add(1, Ordering::SeqCst);
                async move {
                    // Nested through ctx.section(), not a reference in the output.
                    let inner = ctx.section("hello", ()).await?;
                    Ok::<_, Error>(node("Stack").with_children(inner))
                }
            })
            .varies([Dimension::Locale]),
        )
        .section(
            "hello",
            SectionDef::new(|ctx: Ctx| async move {
                Ok::<_, Error>(text(&format!("Hi {}", ctx.user::<String>()?)))
            })
            .varies([Dimension::User]),
        )
        .build();
    let a = app
        .test()
        .stream()
        .channels(["order/1"])
        .user("ann".to_owned())
        .await
        .unwrap();
    let b = app
        .test()
        .stream()
        .channels(["order/1"])
        .user("bob".to_owned())
        .await
        .unwrap();
    a.next().await;
    b.next().await;
    for _ in 0..2 {
        app.publish(
            "order/1",
            vec![ops::replace(section("outer", ()).with_id("x"))],
        )
        .await
        .unwrap();
        assert_eq!(
            a.next().await["ops"][0]["node"]["children"][0]["props"]["text"],
            "Hi ann"
        );
        assert_eq!(
            b.next().await["ops"][0]["node"]["children"][0]["props"]["text"],
            "Hi bob"
        );
    }
    // First publish: one shared attempt, then a render for the other user; second: keyed by user up front.
    assert_eq!(renders.load(Ordering::SeqCst), 4);
    assert_eq!(app.stream_metrics().renders, 4);
    assert_eq!(
        lines
            .joined()
            .matches("declares varies [\"locale\"]")
            .count(),
        1,
        "{}",
        lines.joined()
    );
}

#[tokio::test(start_paused = true)]
async fn publish_awaits_defers_keeps_section_references_and_warns_about_inline_text() {
    let (app, lines, backend) = stream_app(StreamOptions::new());
    let app = app.build();
    let seq = app
        .publish(
            "order/1",
            viewdat::ops![
                ops::replace(defer("d", text("..."), async { Ok(section("status", ())) })),
                ops::update("n").prop("count", 3),
                ops::replace(text("Localized?").with_id("t")),
            ],
        )
        .await
        .unwrap();
    assert_eq!(seq, 1);
    let batch = &backend.replay("order/1", 0, 1000).await.unwrap().unwrap()[0];
    let ops: Value = serde_json::from_str(&batch.ops).unwrap();
    assert_eq!(
        ops[0],
        json!({ "op": "replace", "id": "d", "node": { "section": "status", "id": "d" } })
    );
    let log = lines.joined();
    assert!(
        log.contains("ops[2].node Text.text") && !log.contains("ops[1]"),
        "{log}"
    );
    // A bad channel name is rejected.
    assert!(app.publish("", Vec::<viewdat::Op>::new()).await.is_err());
}

#[tokio::test(start_paused = true)]
async fn replays_from_last_event_id_and_counts_hits_and_misses() {
    let (app, _, _) = stream_app(StreamOptions::new());
    let app = app.build();
    for i in 1..=3 {
        app.publish("order/1", vec![ops::update("s").prop("n", i)])
            .await
            .unwrap();
    }
    let s = app
        .test()
        .stream()
        .channels(["order/1", "order/2"])
        .last_event_id("order%2F1:1,order%2F2:9")
        .await
        .unwrap();
    let got = s.take(3).await;
    assert_eq!(
        got.iter()
            .map(|m| m["seq"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        vec![2, 3, 0]
    );
    let m = app.stream_metrics();
    assert_eq!((m.reconnects, m.replay_hits, m.replay_misses), (1, 1, 1));
}

#[tokio::test]
async fn renders_a_long_replay_a_few_batches_at_a_time_and_stops_early() {
    // (renders, running now, most at once)
    type Seen = Arc<(AtomicUsize, AtomicUsize, AtomicUsize)>;
    async fn published(options: StreamOptions) -> (AppHandle, Seen) {
        let seen = Seen::default();
        let s = seen.clone();
        let (app, _, _) = stream_app(options);
        let app = app
            .section(
                "slow",
                SectionDef::new(move |_: Ctx| {
                    let s = s.clone();
                    async move {
                        s.0.fetch_add(1, Ordering::SeqCst);
                        s.2.fetch_max(s.1.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(1)).await;
                        s.1.fetch_sub(1, Ordering::SeqCst);
                        Ok::<_, Error>(text("a row"))
                    }
                })
                .varies([]),
            )
            .build();
        for _ in 0..100 {
            app.publish(
                "order/1",
                vec![ops::replace(section("slow", ()).with_id("s"))],
            )
            .await
            .unwrap();
        }
        (app, seen)
    }
    let replay = [("Last-Event-ID", "order%2F1:0")];

    let (app, seen) = published(StreamOptions::new()).await;
    let mut body = connect(&app, "?channels=order%2F1", &replay)
        .await
        .into_body();
    read_blocks(&mut body, &mut String::new(), 101).await;
    assert_eq!(seen.0.load(Ordering::SeqCst), 100);
    assert_eq!(seen.2.load(Ordering::SeqCst), 8);

    // Past half the buffer limit the replay is a gap: the rest isn't rendered.
    let (app, seen) = published(StreamOptions::new().max_buffered_bytes(4000)).await;
    let mut body = connect(&app, "?channels=order%2F1", &replay)
        .await
        .into_body();
    let mut out = String::new();
    read_blocks(&mut body, &mut out, 2).await;
    assert!(
        out.contains(r#"{"channel":"order/1","seq":100,"ops":[]}"#),
        "{out}"
    );
    assert!(seen.0.load(Ordering::SeqCst) < 50);

    // Closed while it renders: nothing more is started.
    let (app, seen) = published(StreamOptions::new()).await;
    let body = connect(&app, "?channels=order%2F1", &replay)
        .await
        .into_body();
    while seen.0.load(Ordering::SeqCst) == 0 {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    drop(body);
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(seen.0.load(Ordering::SeqCst) < 100);
}

#[tokio::test(start_paused = true)]
async fn a_hung_section_holds_its_channel_up_only_so_long() {
    let (app, _, _) = stream_app(StreamOptions::new());
    let app = app
        .section(
            "hung",
            SectionDef::new(|_: Ctx| async move {
                std::future::pending::<()>().await;
                Ok::<_, Error>(text(""))
            })
            .varies([]),
        )
        .build();
    let mut body = connect(&app, "?channels=order%2F1", &[]).await.into_body();
    let mut out = String::new();
    read_blocks(&mut body, &mut out, 2).await;
    let first: Vec<viewdat::Op> = vec![
        ops::replace(section("hung", ()).with_id("h")).into(),
        ops::update("s").prop("n", 1).into(),
    ];
    app.publish("order/1", first).await.unwrap();
    app.publish("order/1", vec![ops::update("s").prop("n", 2)])
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(25)).await;
    read_blocks(&mut body, &mut out, 4).await;
    let one = out.find("\"n\":1").expect("the rest of the first batch");
    assert!(
        one < out.find("\"n\":2").expect("the second batch"),
        "{out}"
    );
}

// ── The backend ─────────────────────────────────────────────────────────────

#[tokio::test(start_paused = true)]
async fn memory_backend_keeps_the_last_n_or_the_last_ttl_whichever_keeps_more() {
    let b = MemoryBackend::new().replay_retention(2, Duration::from_secs(60), 100);
    for _ in 0..5 {
        b.publish("c", "[]".into()).await.unwrap();
    }
    // All five are younger than a minute.
    assert_eq!(b.replay("c", 0, 1000).await.unwrap().unwrap().len(), 5);
    assert_eq!(b.age("other").await.unwrap(), None);
    tokio::time::advance(Duration::from_secs(61)).await;
    assert_eq!(b.age("c").await.unwrap(), Some(61_000));
    assert!(b.replay("c", 0, 1000).await.unwrap().is_none());
    let kept = b.replay("c", 3, 1000).await.unwrap().unwrap();
    assert_eq!(kept.iter().map(|x| x.seq).collect::<Vec<_>>(), vec![4, 5]);
    assert_eq!(b.replay("c", 5, 1000).await.unwrap().unwrap().len(), 0);
    assert!(b.replay("c", 6, 1000).await.unwrap().is_none());
    assert_eq!(b.seq("never").await.unwrap(), 0);
}

#[tokio::test(start_paused = true)]
async fn memory_backend_single_flights_expansions_and_expires_them() {
    let b = MemoryBackend::new().expansion_cache(Duration::from_secs(30), 10);
    let calls = Arc::new(AtomicUsize::new(0));
    let compute = |calls: Arc<AtomicUsize>| {
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(10)).await;
            "v".to_owned()
        }) as futures::future::BoxFuture<'static, String>
    };
    let (x, y) = tokio::join!(
        b.expansion("k".into(), compute(calls.clone())),
        b.expansion("k".into(), compute(calls.clone()))
    );
    assert_eq!((&*x.unwrap(), &*y.unwrap()), ("v", "v"));
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    tokio::time::advance(Duration::from_secs(31)).await;
    b.expansion("k".into(), compute(calls.clone()))
        .await
        .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn parses_channels_and_last_event_id() {
    assert_eq!(
        viewdat::__private::parse_channels(Some("a%2Cb,,x,a%2Cb,plus+sign")),
        Some(vec![
            "a,b".to_owned(),
            "x".to_owned(),
            "plus+sign".to_owned()
        ])
    );
    assert_eq!(viewdat::__private::parse_channels(Some("bad%zz")), None);
    assert_eq!(viewdat::__private::parse_channels(None), Some(vec![]));
    let l = viewdat::__private::parse_last_event_id(Some(
        "x:y:1, a%2Cb:2,c:-1,c:x,nocolon,d:1234567890123456,e:1,e:2",
    ));
    assert_eq!(l.len(), 3);
    assert_eq!((l["x:y"], l["a,b"], l["e"]), (1, 2, 2));
}
