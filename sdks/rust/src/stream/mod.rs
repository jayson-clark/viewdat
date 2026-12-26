//! The stream tier of one app instance (streaming §2): open SSE connections,
//! their channel subscriptions, and fan-out of published batches, rendered
//! once per `(channel, seq, variant)` and written as the same bytes to every
//! subscriber of that variant.

use crate::app::{Dimension, Inner};
use crate::channels::{ChannelBackend, PublishedBatch, Unlisten};
use crate::ctx::Ctx;
use crate::encode::Mode;
use crate::error::Logger;
use crate::expand::{ALL_BITS, GUEST_BIT, dimension_bit, expand_ops, varies_bits};
use crate::node::Node;
use crate::ops::Op;
use crate::util::{lock, percent_decode_strict, quoted, random_unit};
use bytes::Bytes;
use futures::FutureExt;
use futures::future::{BoxFuture, Shared, join_all};
use std::collections::{HashMap, HashSet, VecDeque};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Poll, Waker};
use std::time::Duration;
use tokio::time::Instant;

mod conn;
mod hub;
mod options;
mod plans;
mod publish;

use conn::*;
pub(crate) use conn::{Conn, ConnBody};
pub(crate) use hub::{Hub, in_delivery};
pub use options::{DeliveryInfo, OnDelivered, RendersPerPublish, StreamMetrics, StreamOptions};

#[derive(Default)]
struct Counters {
    connects: AtomicU64,
    reconnects: AtomicU64,
    replay_hits: AtomicU64,
    replay_misses: AtomicU64,
    deliveries: AtomicU64,
    renders: AtomicU64,
    rpp: Mutex<RendersPerPublish>,
    slow_closed: AtomicU64,
    age_closed: AtomicU64,
    refused: AtomicU64,
}

fn inc(c: &AtomicU64) {
    c.fetch_add(1, Ordering::Relaxed);
}

// ── Framing (streaming §2.2) ────────────────────────────────────────────────

/// Concurrent `authorize` calls per connect request; the rest wait (streaming §2.8).
const AUTHORIZE_CONCURRENCY: usize = 16;
/// How long one `authorize` call may take (streaming §2.8).
const AUTHORIZE_TIMEOUT: Duration = Duration::from_secs(10);
/// How many batches of a replay render at once for one connection.
const REPLAY_CONCURRENCY: usize = 8;
/// In development, one publish rendering more variants than this on an instance is warned about (sections §2.1).
const RENDER_WARNING: u32 = 50;

const PING: &[u8] = b": ping\n\n";
/// One SSE message: a single `data:` line of JSON and a blank line.
pub(crate) fn sse_frame(json: &str) -> Bytes {
    let mut v = Vec::with_capacity(json.len() + 8);
    v.extend_from_slice(b"data: ");
    v.extend_from_slice(json.as_bytes());
    v.extend_from_slice(b"\n\n");
    Bytes::from(v)
}

pub(crate) fn json_str(s: &str) -> String {
    let mut w = crate::json::Writer::with_capacity(s.len() + 2);
    w.str(s);
    w.into_string()
}

/// A baseline's `age` (streaming §2.2.1): rounded down to 0 or 250 ms times a power of two, so
/// connections opened around the same time get the same bytes and share their compression.
/// Absent from 2 minutes on.
fn baseline_age(ms: Option<u64>) -> Option<u64> {
    match ms? {
        0..250 => Some(0),
        ms @ 250..120_000 => Some(250 << (ms / 250).ilog2()),
        _ => None,
    }
}

fn baseline_message(channel: &str, seq: u64, age: Option<u64>) -> String {
    if let Some(age) = age {
        return format!(
            "{{\"channel\":{},\"seq\":{seq},\"ops\":[],\"age\":{age}}}",
            json_str(channel)
        );
    }
    format!(
        "{{\"channel\":{},\"seq\":{seq},\"ops\":[]}}",
        json_str(channel)
    )
}

/// Parses the `channels` query parameter: comma-separated, each name
/// percent-encoded on its own. Empty items are skipped and duplicates dropped.
/// `None` if a name isn't valid percent-encoding.
pub fn parse_channels(param: Option<&str>) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw in param.unwrap_or("").split(',') {
        if raw.is_empty() {
            continue;
        }
        let name = percent_decode_strict(raw)?;
        if seen.insert(name.clone()) {
            out.push(name);
        }
    }
    Some(out)
}

/// Parses `Last-Event-ID` (streaming §2.3): comma-separated `channel:seq`
/// pairs, each channel percent-encoded, the last `:` separating the seq.
/// Malformed pairs are ignored; for a repeated channel the last pair wins.
pub fn parse_last_event_id(header: Option<&str>) -> HashMap<String, u64> {
    let mut out = HashMap::new();
    for raw in header.unwrap_or("").split(',') {
        let item = raw.trim();
        let Some(at) = item.rfind(':').filter(|&at| at > 0) else {
            continue;
        };
        let seq = &item[at + 1..];
        if seq.is_empty() || seq.len() > 15 || !seq.bytes().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let Some(name) = percent_decode_strict(&item[..at]) else {
            continue;
        };
        out.insert(name, seq.parse().expect("1-15 digits"));
    }
    out
}

/// Channel names are identifiers: non-empty, at most 256 characters (protocol §1).
pub(crate) fn valid_channel(c: &str) -> bool {
    !c.is_empty() && c.encode_utf16().count() <= 256
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> crate::AppHandle {
        crate::App::new(
            crate::Catalog::from_value(serde_json::json!({
                "name": "t", "version": 1, "components": {}
            }))
            .unwrap(),
        )
        .logger(NoLog)
        .channel("*", |_ctx: Ctx, _p: crate::ChannelParams| async { true })
        .build()
    }

    struct NoLog;
    impl Logger for NoLog {
        fn warn(&self, _: &str) {}
        fn error(&self, _: &str) {}
    }

    /// A close that lands between a subscription's `is_closed` check and
    /// its `attach` (forced here by closing first and attaching after, which is
    /// what another worker can interleave) must not leave the channel attached.
    #[tokio::test]
    async fn attach_after_a_racing_close_leaves_nothing_behind() {
        let app = app();
        let s = app.test().stream().await.unwrap();
        let hub = app.inner.hub.clone();
        let conn = lock(&hub.conns).map.values().next().cloned().unwrap();
        // The subscription passed its checks...
        // ...then the connection closes on another worker...
        hub.close(&conn);
        // ...and the subscription attaches.
        assert!(hub.attach(&conn, "order/1").is_none());
        assert!(lock(&hub.channels).is_empty(), "no channel left listening");
        assert!(lock(&conn.subs).is_empty());
        // A publish now queues nothing anywhere.
        app.publish("order/1", Vec::<crate::Op>::new())
            .await
            .unwrap();
        assert_eq!(app.stream_metrics().channels, 0);
        drop(s);
    }

    /// A close between the connection's registration and its age timer being
    /// stored must not leave the timer running.
    #[tokio::test]
    async fn an_age_timer_stored_after_a_close_is_aborted() {
        let app = app();
        let _s = app.test().stream().await.unwrap();
        let hub = app.inner.hub.clone();
        let conn = lock(&hub.conns).map.values().next().cloned().unwrap();
        hub.close(&conn);
        let timer = tokio::spawn(std::future::pending::<()>());
        conn.store_age_timer(timer.abort_handle());
        assert!(timer.await.unwrap_err().is_cancelled());
        assert!(lock(&conn.age_timer).is_none());
    }

    #[tokio::test]
    async fn attach_before_close_is_undone_by_the_close() {
        let app = app();
        let _s = app.test().stream().await.unwrap();
        let hub = app.inner.hub.clone();
        let conn = lock(&hub.conns).map.values().next().cloned().unwrap();
        assert!(hub.attach(&conn, "order/1").is_some());
        hub.close(&conn);
        assert!(lock(&hub.channels).is_empty());
    }
}
