#![cfg(feature = "redis")]
//! The Redis channel backend (streaming Appendix A) against a real Redis: set `REDIS_URL`
//! (`redis://127.0.0.1:6379`); without it these tests pass without running. Each test uses
//! its own random key prefix.

mod support;

use bytes::Bytes;
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use support::{Lines, eventually, shop_catalog};
use viewdat::__private::jcs;
use viewdat::{
    App, AppHandle, ChannelBackend, ChannelParams, Ctx, Dimension, Error, Node, PublishedBatch,
    RedisBackend, SectionDef, StreamOptions, node, ops,
};

fn url() -> Option<String> {
    let u = std::env::var("REDIS_URL").ok().filter(|u| !u.is_empty());
    if u.is_none() {
        eprintln!("skipping: REDIS_URL isn't set");
    }
    u
}

/// A fresh prefix, and its backends; `more` connects more instances to the same Redis.
struct Rig {
    url: String,
    prefix: String,
}

impl Rig {
    fn new() -> Option<Rig> {
        let url = url()?;
        let mut r = [0u8; 6];
        getrandom::fill(&mut r).unwrap();
        let prefix = format!(
            "t{}",
            r.iter().map(|b| format!("{b:02x}")).collect::<String>()
        );
        Some(Rig { url, prefix })
    }
    async fn backend(&self) -> RedisBackend {
        RedisBackend::connect(&self.url, self.prefix.clone())
            .await
            .unwrap()
    }
    /// Deletes this test's keys (every key starts with the random prefix).
    async fn clean(&self) {
        let client = redis::Client::open(self.url.as_str()).unwrap();
        let mut c = client.get_multiplexed_async_connection().await.unwrap();
        let keys: Vec<String> = redis::cmd("KEYS")
            .arg(format!("{}:*", self.prefix))
            .query_async(&mut c)
            .await
            .unwrap();
        if !keys.is_empty() {
            let _: () = redis::cmd("DEL")
                .arg(keys)
                .query_async(&mut c)
                .await
                .unwrap();
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

#[tokio::test]
async fn a_new_channel_starts_at_the_redis_time_and_the_first_publish_is_baseline_plus_one() {
    let Some(rig) = Rig::new() else { return };
    let b = rig.backend().await;
    assert_eq!(b.age("order/1").await.unwrap(), None);
    let base = b.seq("order/1").await.unwrap();
    // The reading script created the key at the Redis time in ms.
    assert!(base.abs_diff(now_ms()) < 10_000, "{base} vs {}", now_ms());
    assert_eq!(
        b.seq("order/1").await.unwrap(),
        base,
        "reading again changes nothing"
    );
    assert_eq!(b.publish("order/1", "[]".into()).await.unwrap(), base + 1);
    assert_eq!(b.publish("order/1", "[]".into()).await.unwrap(), base + 2);
    assert!(b.age("order/1").await.unwrap().unwrap() < 5000);
    // A channel that was never published to starts at the time too (its first seq is the time plus 1).
    let first = b.publish("never", "[]".into()).await.unwrap();
    assert!(first.abs_diff(now_ms()) < 10_000, "{first}");
    rig.clean().await;
}

#[tokio::test]
async fn replay_returns_the_missed_batches_and_the_baseline_otherwise() {
    let Some(rig) = Rig::new() else { return };
    let b = rig.backend().await;
    let base = b.seq("c").await.unwrap();
    for i in 1..=5 {
        b.publish("c", format!("[{{\"op\":\"refresh\",\"n\":{i}}}]"))
            .await
            .unwrap();
    }
    let cur = base + 5;
    // Missed 3: replayed, oldest first, with their source ops.
    let got = b.replay("c", base + 2, 10).await.unwrap().unwrap();
    assert_eq!(
        got.iter().map(|x| x.seq).collect::<Vec<_>>(),
        vec![base + 3, base + 4, base + 5]
    );
    assert_eq!(&*got[0].ops, "[{\"op\":\"refresh\",\"n\":3}]");
    // Up to date: nothing to send. Ahead of the channel, or older than the cap: the baseline (None).
    assert_eq!(b.replay("c", cur, 10).await.unwrap(), Some(vec![]));
    assert_eq!(b.replay("c", cur + 7, 10).await.unwrap(), None);
    assert_eq!(
        b.replay("c", base + 2, 2).await.unwrap(),
        None,
        "3 missed, a cap of 2"
    );
    assert_eq!(
        b.replay("c", base + 3, 2).await.unwrap().map(|v| v.len()),
        Some(2)
    );
    assert_eq!(
        b.replay("c", 0, 1000).await.unwrap(),
        None,
        "far below: the log can't cover it"
    );
    rig.clean().await;
}

fn collector() -> (viewdat::Deliver, Arc<Mutex<Vec<PublishedBatch>>>) {
    let seen: Arc<Mutex<Vec<PublishedBatch>>> = Arc::default();
    let s = seen.clone();
    (Arc::new(move |b| s.lock().unwrap().push(b)), seen)
}

#[tokio::test]
async fn a_publish_on_one_instance_reaches_a_listener_on_another() {
    let Some(rig) = Rig::new() else { return };
    let (a, b) = (rig.backend().await, rig.backend().await);
    let (deliver, seen) = collector();
    let un = b.listen("news", deliver).await.unwrap();
    // The subscription is confirmed before listen resolves, so nothing published now is missed.
    let seq = a
        .publish("news", "[{\"op\":\"refresh\"}]".into())
        .await
        .unwrap();
    eventually("the batch on B", || async {
        !seen.lock().unwrap().is_empty()
    })
    .await;
    {
        let seen = seen.lock().unwrap();
        assert_eq!(
            (seen[0].seq, &*seen[0].channel, &*seen[0].ops),
            (seq, "news", "[{\"op\":\"refresh\"}]")
        );
    }
    // Unsubscribed: nothing more.
    un();
    tokio::time::sleep(Duration::from_millis(100)).await;
    a.publish("news", "[]".into()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(seen.lock().unwrap().len(), 1);
    rig.clean().await;
}

#[cfg(feature = "test-util")]
#[tokio::test]
async fn the_subscriber_resubscribes_and_replays_after_a_reconnect() {
    let Some(rig) = Rig::new() else { return };
    let (a, b) = (rig.backend().await, rig.backend().await);
    let (deliver, seen) = collector();
    let _un = b.listen("news", deliver).await.unwrap();
    // A read on this instance's behalf sets where it is (what a connection's baseline does).
    let base = b.seq("news").await.unwrap();
    let first = a.publish("news", "[]".into()).await.unwrap();
    assert_eq!(first, base + 1);
    eventually("the first batch", || async {
        seen.lock().unwrap().len() == 1
    })
    .await;
    // B's subscriber connection goes away for a while; two batches are published meanwhile.
    b.reconnect_subscriber(Duration::from_millis(300));
    tokio::time::sleep(Duration::from_millis(100)).await;
    a.publish("news", "[]".into()).await.unwrap();
    a.publish("news", "[]".into()).await.unwrap();
    // A new subscriber's baseline, which the others haven't reached.
    b.seq("news").await.unwrap();
    eventually("the replay after the reconnect", || async {
        seen.lock().unwrap().len() == 3
    })
    .await;
    assert_eq!(
        seen.lock()
            .unwrap()
            .iter()
            .map(|x| x.seq)
            .collect::<Vec<_>>(),
        vec![base + 1, base + 2, base + 3]
    );
    // And it listens again.
    a.publish("news", "[]".into()).await.unwrap();
    eventually("a live batch", || async { seen.lock().unwrap().len() == 4 }).await;
    // Closing is graceful: afterwards listening fails, and publishing still works.
    b.close().await;
    assert!(b.listen("other", Arc::new(|_| {})).await.is_err());
    assert!(a.publish("news", "[]".into()).await.is_ok());
    rig.clean().await;
}

/// An app on a backend with a channel `*` everyone may subscribe to.
#[cfg(feature = "test-util")]
#[tokio::test]
async fn a_listener_that_panics_doesnt_end_the_subscriber() {
    let Some(rig) = Rig::new() else { return };
    let lines = Lines::default();
    let a = rig.backend().await;
    let b = RedisBackend::builder(&rig.url, &rig.prefix)
        .logger(lines.clone())
        .connect()
        .await
        .unwrap();
    let panics = Arc::new(|b: PublishedBatch| panic!("seq {}", b.seq));
    let _bad = b.listen("news", panics).await.unwrap();
    let (deliver, seen) = collector();
    let _good = b.listen("news", deliver).await.unwrap();
    b.seq("news").await.unwrap();
    let got = |n: usize| {
        let seen = seen.clone();
        eventually("the batches", move || {
            let ok = seen.lock().unwrap().len() == n;
            async move { ok }
        })
    };
    for n in 1..=2 {
        a.publish("news", "[]".into()).await.unwrap();
        got(n).await;
    }
    // One missed while the connection was gone, and one after that.
    b.reconnect_subscriber(Duration::from_millis(100));
    tokio::time::sleep(Duration::from_millis(50)).await;
    a.publish("news", "[]".into()).await.unwrap();
    got(3).await;
    a.publish("news", "[]".into()).await.unwrap();
    got(4).await;
    let logged = lines.joined();
    assert_eq!(
        logged
            .matches("a listener of channel \"news\" panicked")
            .count(),
        4
    );
    rig.clean().await;
}

/// A proxy to the Redis at `to`, and a switch: while it is false, Redis takes connections and never answers.
async fn stallable(to: &str) -> (String, tokio::sync::watch::Sender<bool>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let addr = to
        .trim_start_matches("redis://")
        .trim_end_matches('/')
        .to_owned();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("redis://{}", listener.local_addr().unwrap());
    let (flow, flowing) = tokio::sync::watch::channel(true);
    tokio::spawn(async move {
        while let Ok((a, _)) = listener.accept().await {
            let b = tokio::net::TcpStream::connect(&addr).await.unwrap();
            let ((ar, aw), (br, bw)) = (a.into_split(), b.into_split());
            for (mut r, mut w) in [(ar, bw), (br, aw)] {
                let mut flowing = flowing.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0; 65536];
                    while let Ok(n @ 1..) = r.read(&mut buf).await {
                        if flowing.wait_for(|f| *f).await.is_err()
                            || w.write_all(&buf[..n]).await.is_err()
                        {
                            break;
                        }
                    }
                });
            }
        }
    });
    (url, flow)
}

#[tokio::test]
async fn a_listen_that_redis_doesnt_confirm_fails_and_works_later() {
    let Some(rig) = Rig::new() else { return };
    let (url, flow) = stallable(&rig.url).await;
    let b = RedisBackend::builder(&url, &rig.prefix)
        .logger(Lines::default())
        .connect()
        .await
        .unwrap();
    let (old, missed) = collector();
    let _old = b.listen("old", old).await.unwrap();
    b.seq("old").await.unwrap();
    flow.send(false).unwrap();
    let (deliver, _) = collector();
    let (deliver2, _) = collector();
    let both = async { tokio::join!(b.listen("new", deliver), b.listen("other", deliver2)) };
    let (x, y) = tokio::time::timeout(Duration::from_secs(8), both)
        .await
        .expect("listen gives up");
    for r in [x.err(), y.err()] {
        let e = r.expect("an error").to_string();
        assert!(e.contains("no answer from Redis"), "{e}");
    }
    // Published by another instance meanwhile.
    rig.backend()
        .await
        .publish("old", "[]".into())
        .await
        .unwrap();
    flow.send(true).unwrap();
    let (deliver, seen) = collector();
    let _new = eventually_ok(|| b.listen("new", deliver.clone())).await;
    b.publish("new", "[]".into()).await.unwrap();
    eventually("both channels", move || {
        let ok = seen.lock().unwrap().len() == 1 && missed.lock().unwrap().len() == 1;
        async move { ok }
    })
    .await;
    rig.clean().await;
}

/// The first success of `f`, tried for a while.
async fn eventually_ok<T, F: Future<Output = viewdat::Result<T>>>(f: impl Fn() -> F) -> T {
    for _ in 0..3 {
        if let Ok(v) = f().await {
            return v;
        }
    }
    f().await.unwrap()
}

fn app_on(backend: RedisBackend) -> AppHandle {
    builder_on(backend).build()
}

fn builder_on(backend: RedisBackend) -> App {
    App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|ctx: Ctx| async move { Ok(ctx.header("authorization").unwrap_or("u1").to_owned()) })
        .stream(StreamOptions::new().backend(backend))
        .channel("*", |_c: Ctx, _p: ChannelParams| async { true })
}

async fn open(app: &AppHandle, channels: &str) -> futures::stream::BoxStream<'static, Bytes> {
    let res = app
        .handle(
            http::Request::get(format!("/_viewdat/stream?channels={channels}"))
                .header("Accept", "text/event-stream")
                .body(Bytes::new())
                .unwrap(),
        )
        .await;
    assert_eq!(res.status(), 200);
    let mut body = res.into_body().boxed();
    let hello = next_message(&mut body).await;
    assert_eq!(hello, json!({}));
    body
}

async fn next_message(body: &mut futures::stream::BoxStream<'static, Bytes>) -> Value {
    let mut buf = String::new();
    loop {
        let chunk = tokio::time::timeout(Duration::from_secs(5), body.next())
            .await
            .expect("a message within 5 s")
            .expect("the stream stays open");
        buf.push_str(std::str::from_utf8(&chunk).unwrap());
        if let Some(line) = buf.lines().find_map(|l| l.strip_prefix("data: ")) {
            return serde_json::from_str(line).unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_instances_one_redis_deliver() {
    let Some(rig) = Rig::new() else { return };
    let (a, b) = (app_on(rig.backend().await), app_on(rig.backend().await));
    // A connection held by B, with a baseline, then a batch published on A.
    let mut body = open(&b, "news").await;
    let baseline = next_message(&mut body).await;
    assert_eq!(baseline["ops"], json!([]));
    let base = baseline["seq"].as_u64().unwrap();
    let seq = a.publish("news", ops![viewdat::refresh()]).await.unwrap();
    assert_eq!(seq, base + 1);
    let m = next_message(&mut body).await;
    assert_eq!(
        (m["channel"].clone(), m["seq"].clone(), m["ops"].clone()),
        (
            json!("news"),
            json!(seq),
            json!([{ "op": "run", "action": { "do": "refresh" } }])
        )
    );

    rig.clean().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_variant_is_rendered_once_across_instances_but_never_shared_for_users() {
    let Some(rig) = Rig::new() else { return };
    let renders = Arc::new(AtomicUsize::new(0));
    let with = |backend: RedisBackend, varies: Vec<Dimension>| {
        let r = renders.clone();
        builder_on(backend)
            .section(
                "slow",
                SectionDef::new(move |_ctx: Ctx| {
                    let r = r.clone();
                    async move {
                        r.fetch_add(1, Ordering::SeqCst);
                        // Long enough for the other instance to find the lock held.
                        tokio::time::sleep(Duration::from_millis(150)).await;
                        Ok::<_, Error>(node("Text").with_prop("text", "shared"))
                    }
                })
                .varies(varies),
            )
            .build()
    };
    let publish_slow = |app: &AppHandle, channel: &'static str| {
        let app = app.clone();
        async move {
            app.publish(
                channel,
                ops![ops::insert("list", [viewdat::section("slow", ())])],
            )
            .await
            .unwrap()
        }
    };

    // Both instances have a subscriber of the same locale: one render for the whole tier.
    let (a, b) = (
        with(rig.backend().await, vec![Dimension::Locale]),
        with(rig.backend().await, vec![Dimension::Locale]),
    );
    let mut ba = open(&a, "shared").await;
    let mut bb = open(&b, "shared").await;
    next_message(&mut ba).await;
    next_message(&mut bb).await;
    publish_slow(&a, "shared").await;
    let (ma, mb) = (next_message(&mut ba).await, next_message(&mut bb).await);
    assert_eq!(jcs(&ma), jcs(&mb));
    assert_eq!(ma["ops"][0]["nodes"][0]["props"]["text"], "shared");
    assert_eq!(
        renders.load(Ordering::SeqCst),
        1,
        "single-flight across instances"
    );

    // A variant with the user in it bypasses the shared cache: each instance renders its own.
    renders.store(0, Ordering::SeqCst);
    let (a, b) = (
        with(rig.backend().await, vec![Dimension::User]),
        with(rig.backend().await, vec![Dimension::User]),
    );
    let mut ba = open(&a, "personal").await;
    let mut bb = open(&b, "personal").await;
    next_message(&mut ba).await;
    next_message(&mut bb).await;
    publish_slow(&a, "personal").await;
    next_message(&mut ba).await;
    next_message(&mut bb).await;
    assert_eq!(renders.load(Ordering::SeqCst), 2);
    rig.clean().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn learned_widenings_are_shared() {
    let Some(rig) = Rig::new() else { return };
    let (a, b) = (rig.backend().await, rig.backend().await);
    let key = r#"["inner","outer"]"#;
    assert_eq!(b.widenings(key).await.unwrap(), Vec::<String>::new());
    a.widen(key, &["locale", "timezone"]).await.unwrap();
    // B's own cache of the (empty) answer lasts a few seconds: a fresh instance sees it at once.
    let c = rig.backend().await;
    let mut got = c.widenings(key).await.unwrap();
    got.sort();
    assert_eq!(got, vec!["locale", "timezone"]);
    rig.clean().await;
    let _: Option<Node> = None;
}

/// Streaming §2.4 orders messages only within a channel, and Redis pub/sub may deliver two
/// channels' batches in either order, so this runner compares per channel (conformance README,
/// `stream`): every list of channel messages is stably grouped by channel, keeping each channel's order.
fn by_channel(v: Value) -> Value {
    match v {
        Value::Array(items) => {
            let mut items: Vec<Value> = items.into_iter().map(by_channel).collect();
            if items
                .iter()
                .all(|m| m.get("channel").is_some() && m.get("publish").is_none())
            {
                items.sort_by(|a, b| a["channel"].as_str().cmp(&b["channel"].as_str()));
            }
            Value::Array(items)
        }
        Value::Object(map) => {
            Value::Object(map.into_iter().map(|(k, v)| (k, by_channel(v))).collect())
        }
        other => other,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_stream_fixtures_pass_on_redis_with_relative_seqs() {
    let Some(rig) = Rig::new() else { return };
    if !support::has_spec() {
        return;
    }
    let fixtures = support::fixtures("stream");
    let mut failures = Vec::new();
    let mut ran = 0;
    for (name, fx) in &fixtures {
        // The log keeps at least 1,000 batches while it is listened to, so a `retain` of a few can't be set.
        if fx.get("retain").is_some() {
            continue;
        }
        // Each fixture gets fresh keys.
        let r = Rig {
            url: rig.url.clone(),
            prefix: format!("{}x{ran}", rig.prefix),
        };
        ran += 1;
        let (hello, got) = support::streaming::run_stream_on(fx, Some(r.backend().await)).await;
        if hello
            .as_object()
            .is_none_or(|h| h.keys().any(|k| k != "recoveryWindow"))
        {
            failures.push(format!("{name}: bad hello {hello}"));
        }
        for k in ["expect", "others", "steps"] {
            let exp = by_channel(fx.get(k).cloned().unwrap_or(Value::Null));
            let g = by_channel(got.get(k).cloned().unwrap_or(Value::Null));
            if jcs(&exp) != jcs(&g) {
                failures.push(format!(
                    "{name} ({k}): {}\n  expected {exp}\n  got      {g}",
                    fx["description"]
                ));
            }
        }
        r.clean().await;
    }
    assert!(ran >= 10, "ran {ran} fixtures");
    assert!(failures.is_empty(), "{}", failures.join("\n\n"));
}

#[cfg(feature = "test-util")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reconnects_under_load_lose_and_reorder_nothing() {
    let Some(rig) = Rig::new() else { return };
    let (a, b) = (rig.backend().await, rig.backend().await);
    let (deliver, seen) = collector();
    let _un = b.listen("load", deliver).await.unwrap();
    let base = b.seq("load").await.unwrap();
    const N: u64 = 300;
    let publisher = tokio::spawn(async move {
        for _ in 0..N {
            a.publish("load", "[]".into()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    });
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(60)).await;
        b.reconnect_subscriber(Duration::from_millis(80));
    }
    publisher.await.unwrap();
    eventually("every batch", || async {
        seen.lock().unwrap().iter().any(|x| x.seq == base + N)
    })
    .await;
    // Duplicates are fine (a connection drops those at or below its baseline); gaps and
    // reordering are not: the first sight of each seq is in order, with none missing.
    let mut next = base + 1;
    for x in seen.lock().unwrap().iter() {
        if x.seq == next {
            next += 1;
        } else {
            assert!(x.seq < next, "seq {} arrived before {next}", x.seq);
        }
    }
    assert_eq!(next, base + N + 1);
    rig.clean().await;
}

/// The baseline of a listened channel counts as delivered: with no live delivery since `listen`
/// (only `seq()`), a batch published while the subscriber is down is still replayed.
#[cfg(feature = "test-util")]
#[tokio::test]
async fn a_baseline_alone_is_where_a_reconnect_resumes() {
    let Some(rig) = Rig::new() else { return };
    let (a, b) = (rig.backend().await, rig.backend().await);
    let (deliver, seen) = collector();
    let _un = b.listen("c", deliver).await.unwrap();
    let base = b.seq("c").await.unwrap();
    b.reconnect_subscriber(Duration::from_millis(300));
    tokio::time::sleep(Duration::from_millis(100)).await;
    a.publish("c", "[]".into()).await.unwrap();
    eventually("the batch published during the outage", || async {
        seen.lock().unwrap().iter().any(|x| x.seq == base + 1)
    })
    .await;
    rig.clean().await;
}

/// A render that is dropped (a cancelled request) gives up the single-flight lock at once, not after its 5 s expiry.
#[tokio::test]
async fn a_dropped_render_releases_the_expansion_lock() {
    let Some(rig) = Rig::new() else { return };
    let a = rig.backend().await;
    let render = a.expansion("k".into(), futures::future::pending().boxed());
    assert!(
        tokio::time::timeout(Duration::from_millis(200), render)
            .await
            .is_err()
    );
    let client = redis::Client::open(rig.url.as_str()).unwrap();
    let c = client.get_multiplexed_async_connection().await.unwrap();
    eventually("the lock is released", || async {
        let mut c = c.clone();
        let keys: Vec<String> = redis::cmd("KEYS")
            .arg(format!("{}:lock:*", rig.prefix))
            .query_async(&mut c)
            .await
            .unwrap();
        keys.is_empty()
    })
    .await;
    rig.clean().await;
}
