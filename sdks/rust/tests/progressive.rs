//! Progressive documents (streaming §1) beyond the conformance fixtures: framing, compression, cancellation, and defers
//! outside them.

mod support;

use futures::StreamExt;
use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use support::{Lines, base, get, json_of, shop_catalog, text, whole};
use viewdat::{
    App, AppHandle, Ctx, Document, Error, Mode, Route, SectionDef, defer, json, node, ops, section,
};

const NDJSON: &str = "application/vnd.viewdat+ndjson, application/vnd.viewdat+json;q=0.9";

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
    let res = app.handle(get("/home", &[("Accept", NDJSON)])).await;
    assert_eq!(res.status(), 200);
    assert_eq!(
        res.headers()["content-type"],
        "application/vnd.viewdat+ndjson"
    );
    assert!(res.headers().get("etag").is_none());
    let chunks = res.into_body().collect::<Vec<_>>().await;
    assert_eq!(chunks.len(), 2, "one chunk per line");
    let first: Value = serde_json::from_slice(&chunks[0]).unwrap();
    assert_eq!(first["deferred"], json!(["recs"]));
    assert!(chunks.iter().all(|c| c.ends_with(b"\n")));

    // Plain JSON clients get everything inline, with a content-hash ETag.
    let res = app.handle(get("/home", &[])).await;
    assert!(res.headers().get("etag").is_some());
    let doc = json_of(&whole(res));
    assert_eq!(doc["root"]["children"][1]["id"], "recs");
}

#[tokio::test(start_paused = true)]
async fn a_version_function_gives_progressive_responses_an_etag_and_answers_304_before_rendering() {
    let app = progressive_app(Arc::default());
    let res = app.handle(get("/versioned", &[("Accept", NDJSON)])).await;
    let etag = res.headers()["etag"].to_str().unwrap().to_owned();
    assert_eq!(
        res.headers()["content-type"],
        "application/vnd.viewdat+ndjson"
    );
    let res = app
        .handle(get(
            "/versioned",
            &[("Accept", NDJSON), ("If-None-Match", &etag)],
        ))
        .await;
    assert_eq!(res.status(), 304);
}

#[tokio::test(start_paused = true)]
async fn dropping_the_body_cancels_deferred_renders() {
    let cancelled = Arc::new(AtomicBool::new(false));
    let app = progressive_app(cancelled.clone());
    let res = app.handle(get("/home", &[("Accept", NDJSON)])).await;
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

/// A part's future that holds the section's `Ctx`, which holds the parts, is cancelled too.
#[tokio::test(start_paused = true)]
async fn an_abandoned_progressive_request_cancels_parts_that_captured_the_ctx() {
    let (sent, mut held) = tokio::sync::mpsc::channel::<()>(1);
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .section(
            "deferring",
            SectionDef::new(move |ctx: Ctx| {
                let sent = sent.clone();
                async move {
                    Ok::<_, Error>(
                        node("Stack").with_child(defer("p", node("Text"), async move {
                            let _held = (sent, ctx);
                            std::future::pending::<()>().await;
                            Ok(node("Text"))
                        })),
                    )
                }
            }),
        )
        .section(
            "slow",
            SectionDef::new(|_ctx: Ctx| async {
                std::future::pending::<()>().await;
                Ok::<_, Error>(node("Text"))
            }),
        )
        .view("/", |_ctx: Ctx| async {
            let both = [section("deferring", ()), section("slow", ())];
            Document::new(node("Stack").with_children(both))
        })
        .build();
    let req = get("/", &[("Accept", NDJSON)]);
    let r = tokio::time::timeout(Duration::from_secs(5), app.handle(req)).await;
    assert!(r.is_err());
    drop(app);
    // `None` once the app and the part's future, the only ones with a sender, are gone.
    let gone = tokio::time::timeout(Duration::from_secs(5), held.recv()).await;
    assert_eq!(gone, Ok(None));
}

/// Dropping a progressive request before its response starts cancels the parts already started.
#[tokio::test(start_paused = true)]
async fn an_abandoned_progressive_request_cancels_its_parts() {
    let cancelled = Arc::new(AtomicBool::new(false));
    let started = Arc::new(tokio::sync::Notify::new());
    let (c, st) = (cancelled.clone(), started.clone());
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .section(
            "slow",
            SectionDef::new(|_ctx: Ctx| async {
                std::future::pending::<()>().await;
                Ok::<_, Error>(node("Text"))
            }),
        )
        .view("/", move |_ctx: Ctx| {
            let (c, st) = (c.clone(), st.clone());
            async move {
                struct Guard(Arc<AtomicBool>);
                impl Drop for Guard {
                    fn drop(&mut self) {
                        self.0.store(true, Ordering::SeqCst);
                    }
                }
                Document::new(
                    node("Stack")
                        .with_child(defer("p", node("Text"), async move {
                            let _g = Guard(c);
                            st.notify_one();
                            std::future::pending::<()>().await;
                            Ok(node("Text"))
                        }))
                        .with_child(section("slow", ())),
                )
            }
        })
        .build();
    let req = get("/", &[("Accept", NDJSON)]);
    // The section never finishes, so the response never starts; the client gives up.
    let r = tokio::time::timeout(Duration::from_secs(5), app.handle(req)).await;
    assert!(r.is_err());
    started.notified().await;
    tokio::task::yield_now().await;
    assert!(
        cancelled.load(Ordering::SeqCst),
        "the part was cancelled with the request"
    );
}

#[cfg(feature = "compression")]
#[tokio::test(start_paused = true)]
async fn ndjson_is_compressed_and_flushed_after_every_line() {
    for encoding in ["gzip", "br"] {
        let app = progressive_app(Arc::default());
        let res = app
            .handle(get(
                "/home",
                &[("Accept", NDJSON), ("Accept-Encoding", encoding)],
            ))
            .await;
        let want = if encoding == "br" { "br" } else { "gzip" };
        assert_eq!(res.headers()["content-encoding"], want);
        let chunks = res.into_body().collect::<Vec<_>>().await;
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

#[test]
#[should_panic(expected = "already has the id")]
fn defer_panics_when_the_placeholder_has_another_id() {
    let _ = defer("recs", node("Text").with_id("other"), async {
        Ok(node("Text"))
    });
}

#[test]
fn defer_accepts_a_placeholder_with_its_own_id_or_none() {
    let _ = defer("recs", node("Text").with_id("recs"), async {
        Ok(node("Text"))
    });
    let _ = defer("recs", node("Text"), async { Ok(node("Text")) });
}
