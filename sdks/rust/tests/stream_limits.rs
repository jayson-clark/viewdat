//! What bounds a live connection: caps, the most channels, its age, and shutdown.

mod support;

use bytes::Bytes;
use std::time::Duration;
use support::{Lines, shop_catalog};
use viewdat::http::Body;
use viewdat::{App, AppHandle, ChannelParams, Ctx, Mode, StreamOptions, Value, json};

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
