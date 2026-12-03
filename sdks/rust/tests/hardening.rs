//! Production hardening: stream limits, shutdown,
//! connection age, re-entrant publishes, identity, defer ids, and cancellation of
//! abandoned progressive renders. Time is paused; nothing sleeps for real.

mod support;

use bytes::Bytes;
use std::borrow::Cow;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use support::{HandleBytes, Lines, shop_catalog};
use viewdat::http::Body;
use viewdat::{
    App, AppHandle, ChannelParams, Ctx, Document, Error, Mode, SectionDef, StreamOptions, Value,
    ViewdatUser, defer, json, node, ops, section,
};

fn app(options: StreamOptions) -> (AppHandle, Lines) {
    let lines = Lines::default();
    let app = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(lines.clone())
        .auth(|ctx: Ctx| async move { Ok(ctx.header("authorization").unwrap_or("u1").to_owned()) })
        .stream(options)
        .channel("*", |_ctx: Ctx, _p: ChannelParams| async { true })
        .build();
    (app, lines)
}

fn open_req(user: &str, channels: &str) -> http::Request<Bytes> {
    http::Request::get(format!("/_viewdat/stream?channels={channels}"))
        .header("Authorization", user)
        .body(Bytes::new())
        .unwrap()
}

async fn status(app: &AppHandle, req: http::Request<Bytes>) -> (u16, Value, Option<String>, Body) {
    let res = app.handle(req).await;
    let s = res.status().as_u16();
    let retry = res
        .headers()
        .get("retry-after")
        .map(|v| v.to_str().unwrap().to_owned());
    let body = res.into_body();
    if body.is_streaming() {
        return (s, Value::Null, retry, body);
    }
    let b = body.into_bytes().unwrap();
    (
        s,
        serde_json::from_slice(&b).unwrap_or(Value::Null),
        retry,
        Body::empty(),
    )
}

#[tokio::test(start_paused = true)]
async fn caps_connections_per_user_and_per_process() {
    let (app, _) = app(StreamOptions::new()
        .max_connections_per_user(2)
        .max_connections(3));
    let (a, _, _, b1) = status(&app, open_req("u1", "")).await;
    let (b, _, _, b2) = status(&app, open_req("u1", "")).await;
    assert_eq!((a, b), (200, 200));
    let (s, body, _, _) = status(&app, open_req("u1", "")).await;
    assert_eq!(
        (s, body["error"]["code"].as_str()),
        (429, Some("too_many_connections"))
    );
    // Another user still gets in, up to the process cap.
    let (s, _, _, b3) = status(&app, open_req("u2", "")).await;
    assert_eq!(s, 200);
    let (s, body, retry, _) = status(&app, open_req("u3", "")).await;
    assert_eq!(
        (s, body["error"]["code"].as_str()),
        (503, Some("overloaded"))
    );
    assert_eq!(retry.as_deref(), Some("5"));
    // A closed connection frees its slots.
    drop(b1);
    let (s, _, _, _b4) = status(&app, open_req("u1", "")).await;
    assert_eq!(s, 200);
    assert_eq!(app.stream_metrics().refused, 2);
    drop((b2, b3));
}

#[tokio::test(start_paused = true)]
async fn close_streams_refuses_new_connections_with_shutting_down() {
    let (app, _) = app(StreamOptions::new());
    let s = app.test().stream().channels(["a"]).await.unwrap();
    s.next().await;
    app.drain_streams();
    tokio::task::yield_now().await;
    let (st, body, retry, _) = status(&app, open_req("u1", "")).await;
    assert_eq!(
        (st, body["error"]["code"].as_str()),
        (503, Some("shutting_down"))
    );
    assert_eq!(retry.as_deref(), Some("1"));
    // Production: a 5xx carries no message.
    assert!(body["error"].get("message").is_none());
}

#[tokio::test(start_paused = true)]
async fn connections_close_at_their_max_age() {
    let (app, _) = app(StreamOptions::new().max_connection_age(Duration::from_secs(100)));
    let s = app.test().stream().channels(["a"]).await.unwrap();
    s.next().await;
    tokio::time::advance(Duration::from_secs(89)).await;
    assert!(!s.ended(), "not before 0.9 × the age");
    tokio::time::advance(Duration::from_secs(12)).await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert!(s.ended());
    assert_eq!(app.stream_metrics().age_closed, 1);
}

#[tokio::test(start_paused = true)]
async fn channels_past_the_cap_are_too_many_channels_on_connect() {
    let (app, _) = app(StreamOptions::new().max_channels_per_connection(2));
    let s = app.test().stream().channels(["a", "b", "c"]).await.unwrap();
    let msgs = s.take(3).await;
    assert_eq!(
        msgs[2],
        json!({ "channel": "c", "error": { "code": "too_many_channels" } })
    );
}

/// A section rendered for a channel delivery may publish (re-entrantly) without deadlocking.
#[tokio::test(start_paused = true)]
async fn a_section_render_may_publish() {
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .channel("*", |_ctx: Ctx, _p: ChannelParams| async { true })
        .section(
            "echo",
            SectionDef::new(|ctx: Ctx| async move {
                ctx.app()
                    .publish("audit", vec![ops::update("log").prop("n", 1)])
                    .await?;
                Ok::<_, Error>(node("Text").with_prop("text", "hi"))
            }),
        )
        .build();
    let main = app
        .test()
        .stream()
        .channels(["main", "audit"])
        .await
        .unwrap();
    main.take(2).await;
    app.publish("main", vec![ops::replace(section("echo", ()).with_id("e"))])
        .await
        .unwrap();
    let a = main.next_within(Duration::from_secs(1)).await.unwrap();
    let b = main.next_within(Duration::from_secs(1)).await.unwrap();
    let mut channels = [a["channel"].clone(), b["channel"].clone()];
    channels.sort_by_key(|c| c.to_string());
    assert_eq!(channels, [json!("audit"), json!("main")]);
}

struct Anonymous;
impl ViewdatUser for Anonymous {
    fn id(&self) -> Option<Cow<'_, str>> {
        None
    }
}

#[tokio::test]
async fn a_user_without_identity_is_a_500_configuration_error_unless_identity_is_set() {
    let lines = Lines::default();
    let view = |ctx: Ctx| async move {
        Ok::<_, Error>(Document::new(
            node("Text").with_prop("text", ctx.identity()?),
        ))
    };
    let app = App::new(shop_catalog())
        .mode(Mode::Development)
        .logger(lines.clone())
        .auth(|_ctx: Ctx| async { Ok(Anonymous) })
        .view("/", view)
        .build();
    let res = app
        .handle_bytes(http::Request::get("/").body(Bytes::new()).unwrap())
        .await;
    assert_eq!(res.status(), 500);
    assert!(
        lines.joined().contains("App::identity"),
        "{}",
        lines.joined()
    );

    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(Anonymous) })
        .identity(|_u: &Anonymous| "fixed".to_owned())
        .view("/", |ctx: Ctx| async move {
            Ok::<_, Error>(Document::new(
                node("Text").with_prop("text", ctx.identity()?),
            ))
        })
        .build();
    let doc = app.test().view("/").await.unwrap();
    assert_eq!(doc.doc()["root"]["props"]["text"], "fixed");
}

struct EmptyId;
impl ViewdatUser for EmptyId {
    fn id(&self) -> Option<Cow<'_, str>> {
        Some(Cow::Borrowed(""))
    }
}

/// An empty id is not an identity: a request that needs one fails.
#[tokio::test]
async fn an_empty_identity_is_a_500_configuration_error() {
    let view = |ctx: Ctx| async move {
        Ok::<_, Error>(Document::new(
            node("Text").with_prop("text", ctx.identity()?),
        ))
    };
    let get = |app: AppHandle| async move {
        app.handle_bytes(http::Request::get("/").body(Bytes::new()).unwrap())
            .await
            .status()
    };
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(EmptyId) })
        .view("/", view)
        .build();
    assert_eq!(get(app).await, 500);
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(Anonymous) })
        .identity(|_u: &Anonymous| String::new())
        .view("/", view)
        .build();
    assert_eq!(get(app).await, 500);
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(serde_json::json!({ "id": "" })) })
        .view("/", view)
        .build();
    assert_eq!(get(app).await, 500);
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
    let req = http::Request::get("/")
        .header("Accept", "application/vnd.viewdat+ndjson")
        .body(Bytes::new())
        .unwrap();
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

/// Identity is resolved on first use (protocol §14): a user without one works until something asks.
#[tokio::test]
async fn a_user_without_identity_works_until_something_asks_for_it() {
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(Anonymous) })
        .view("/", |_ctx: Ctx| async {
            Document::new(node("Text").with_prop("text", "x"))
        })
        .build();
    let res = app
        .handle_bytes(http::Request::get("/").body(Bytes::new()).unwrap())
        .await;
    assert_eq!(res.status(), 200);
}
