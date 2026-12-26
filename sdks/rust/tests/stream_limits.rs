//! What bounds a live connection: caps, the most channels, its age, and shutdown.

mod support;

use bytes::Bytes;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use support::{Lines, get, header, shop_catalog};
use viewdat::http::Body;
use viewdat::{App, AppHandle, ChannelParams, Ctx, Mode, StreamOptions, Value, json, ops};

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
    get(
        &format!("/_viewdat/stream?channels={channels}"),
        &[("Authorization", user)],
    )
}

async fn status(app: &AppHandle, req: http::Request<Bytes>) -> (u16, Value, Option<String>, Body) {
    let res = app.handle(req).await;
    let s = res.status().as_u16();
    let retry = header(&res, "retry-after").map(str::to_owned);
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
async fn refuses_before_auth_runs() {
    let auths = Arc::new(AtomicUsize::new(0));
    let n = auths.clone();
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(move |_ctx: Ctx| {
            n.fetch_add(1, Ordering::SeqCst);
            async { Ok("u1".to_owned()) }
        })
        .stream(StreamOptions::new().max_connections(1))
        .channel("*", |_ctx: Ctx, _p: ChannelParams| async { true })
        .build();
    let (s, _, _, open) = status(&app, open_req("u1", "")).await;
    assert_eq!((s, auths.load(Ordering::SeqCst)), (200, 1));
    let (s, body, retry, _) = status(&app, open_req("u1", "")).await;
    assert_eq!(
        (s, body["error"]["code"].as_str(), retry.as_deref()),
        (503, Some("overloaded"), Some("5"))
    );
    drop(open);
    app.drain_streams();
    let (s, ..) = status(&app, open_req("u1", "")).await;
    assert_eq!((s, auths.load(Ordering::SeqCst)), (503, 1));
    assert_eq!(app.stream_metrics().refused, 2);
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

#[tokio::test(start_paused = true)]
async fn an_authorize_that_takes_over_10_s_is_forbidden_counted_from_when_it_starts() {
    let lines = Lines::default();
    let started = Arc::new(AtomicUsize::new(0));
    let n = started.clone();
    let app = App::new(shop_catalog())
        .logger(lines.clone())
        .channel("stuck/:n", move |_ctx: Ctx, _p: ChannelParams| {
            n.fetch_add(1, Ordering::SeqCst);
            std::future::pending::<bool>()
        })
        .channel("ok", |_ctx: Ctx, _p: ChannelParams| async { true })
        .build();
    // The 17th waits for one of the first 16.
    let mut channels: Vec<String> = (0..17).map(|n| format!("stuck/{n}")).collect();
    channels.push("ok".into());
    let s = app
        .test()
        .stream()
        .channels(channels.clone())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(9)).await;
    assert_eq!(started.load(Ordering::SeqCst), 16);
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(started.load(Ordering::SeqCst), 17);
    tokio::time::sleep(Duration::from_secs(10)).await;
    let got = s.take(18).await;
    for (channel, m) in channels[..17].iter().zip(&got) {
        assert_eq!(
            *m,
            json!({ "channel": channel, "error": { "code": "forbidden" } })
        );
    }
    assert_eq!(got[17]["ops"], json!([]));
    assert!(lines.joined().contains(
        "channel \"stuck/0\": authorization failed (it took longer than 10 s); treated as forbidden"
    ));
}

#[tokio::test(start_paused = true)]
async fn batches_queued_behind_the_initial_messages_count_unless_there_is_only_one() {
    let held = Arc::new(tokio::sync::Semaphore::new(0));
    let start = async |channels: &[&str]| {
        let held = held.clone();
        let app = App::new(shop_catalog())
            .mode(Mode::Production)
            .logger(Lines::default())
            .stream(StreamOptions::new().max_buffered_bytes(1000))
            .channel("held", move |_ctx: Ctx, _p: ChannelParams| {
                let held = held.clone();
                async move { held.acquire().await.is_ok() }
            })
            .channel("*", |_ctx: Ctx, _p: ChannelParams| async { true })
            .build();
        let channels = [&["held"], channels].concat();
        let s = app.test().stream().channels(channels).await.unwrap();
        tokio::time::sleep(Duration::from_millis(1)).await;
        (app, s)
    };
    let publish = async |app: &AppHandle, channel: &str, size: usize| {
        let batch = vec![ops::set_state(json!({ "a": "x".repeat(size) }))];
        app.publish(channel, batch).await.unwrap();
    };
    // Over the limit, summed over the channels.
    let (app, s) = start(&["a", "b"]).await;
    publish(&app, "a", 600).await;
    assert_eq!(app.stream_metrics().connections, 1);
    publish(&app, "b", 600).await;
    let m = app.stream_metrics();
    assert_eq!((m.connections, m.channels, m.slow_closed), (0, 0, 1));
    drop(s);
    // One batch of any size, and several within the limit.
    let (one, one_s) = start(&["a"]).await;
    publish(&one, "a", 5000).await;
    let (few, few_s) = start(&["a", "b"]).await;
    for ch in ["a", "b", "a"] {
        publish(&few, ch, 250).await;
    }
    held.add_permits(10);
    assert_eq!(one_s.take(3).await[2]["seq"], 1);
    let got: Vec<_> = few_s.take(6).await[3..]
        .iter()
        .map(|m| format!("{} {}", m["channel"], m["seq"]))
        .collect();
    assert_eq!(got, [r#""a" 1"#, r#""a" 2"#, r#""b" 1"#]);
    // What was queued is no longer counted.
    for (app, s) in [(one, one_s), (few, few_s)] {
        publish(&app, "a", 900).await;
        s.next().await;
        let m = app.stream_metrics();
        assert_eq!((m.connections, m.slow_closed), (1, 0));
    }
}
