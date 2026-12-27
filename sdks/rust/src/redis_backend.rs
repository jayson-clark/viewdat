//! The Redis channel backend (streaming Appendix A): seqs, replay logs, and fan-out
//! across instances, and an expansion cache and learned widenings shared by the whole tier.
//!
//! One command connection (a [`ConnectionManager`]) runs the three Lua scripts and the
//! cache commands. One dedicated subscriber connection, owned by one task, holds every
//! subscription of the instance: the channels its connections listen to. When it drops, the task reconnects, resubscribes (awaiting each),
//! and replays what was missed.

use crate::channels::{BoxFuture, ChannelBackend, Deliver, PublishedBatch, Unlisten};
use crate::error::{Error, Logger, Result, StderrLogger};
use crate::util::{lock, quoted};
use futures::{FutureExt, StreamExt};
use redis::aio::ConnectionManager;
use redis::{Msg, Script, Value as Reply};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

/// How long what a section's output was found to vary on is kept (Appendix A.6).
const WIDEN_MS: u32 = 86_400_000;
/// How long a rendered variant is kept (Appendix A.5).
const EXPANSION_MS: u32 = 30_000;
/// How long an instance holds the lock of a variant it renders.
const LOCK_MS: u32 = 5_000;
/// How often the others look for the value, and how long before they render their own.
const EXPANSION_POLL: Duration = Duration::from_millis(25);
const EXPANSION_WAIT: Duration = Duration::from_secs(5);

/// How long Redis may take to connect the subscriber or confirm a subscription. The command connection has limits
/// of its own.
const ANSWER: Duration = Duration::from_secs(5);

/// What Redis answers, or an error when it takes the connection but doesn't answer.
async fn answered<T>(reply: impl Future<Output = redis::RedisResult<T>>) -> Result<T> {
    match tokio::time::timeout(ANSWER, reply).await {
        Ok(r) => Ok(r?),
        Err(_) => Err(no_answer()),
    }
}

fn no_answer() -> Error {
    Error::internal(format!("no answer from Redis after {ANSWER:?}"))
}

/// The publish script (Appendix A.3), verbatim.
const PUBLISH: &str = r#"local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('SET', KEYS[1], string.format('%d', now))
end
local seq = string.format('%d', redis.call('INCR', KEYS[1]))
redis.call('XADD', KEYS[2], '*', 'seq', seq, 'ops', ARGV[1])
local listeners = redis.call('PUBLISH', ARGV[2], seq .. '\n' .. ARGV[1])
local cutoff = string.format('%d', now - tonumber(ARGV[3]))
if listeners > 0 then
  local len = redis.call('XLEN', KEYS[2])
  local keep = tonumber(ARGV[4])
  if len > keep then
    redis.call('XTRIM', KEYS[2], 'MINID', '~', cutoff, 'LIMIT', len - keep)
  end
  redis.call('PEXPIRE', KEYS[2], 86400000)
else
  redis.call('XTRIM', KEYS[2], 'MINID', '~', cutoff)
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
end
redis.call('PEXPIRE', KEYS[1], 604800000)
return tonumber(seq)"#;

/// The age script (Appendix A.4), verbatim.
const AGE: &str = r#"local t = redis.call('TIME')
local e = redis.call('XREVRANGE', KEYS[1], '+', '-', 'COUNT', 1)
if #e == 0 then return -1 end
return math.max(0, t[1] * 1000 + math.floor(t[2] / 1000) - tonumber(string.match(e[1][1], '^%d+')))"#;

/// The read script (Appendix A.4), verbatim.
const READ: &str = r#"local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('SET', KEYS[1], string.format('%d', now))
end
redis.call('PEXPIRE', KEYS[1], 604800000)
local cur = tonumber(redis.call('GET', KEYS[1]))
local out = { cur }
local n = cur - tonumber(ARGV[1])
if tonumber(ARGV[1]) < 0 or n <= 0 or n > tonumber(ARGV[2]) then return out end
local es = redis.call('XREVRANGE', KEYS[2], '+', '-', 'COUNT', n)
if #es ~= n then return out end
for i = 1, n do
  local f, s, o = es[i][2]
  for j = 1, #f, 2 do
    if f[j] == 'seq' then s = f[j + 1] elseif f[j] == 'ops' then o = f[j + 1] end
  end
  if tonumber(s) ~= cur - (i - 1) or o == nil then return { cur } end
  out[2 * (n - i + 1)] = s
  out[2 * (n - i + 1) + 1] = o
end
return out"#;

/// The longest wait between attempts to reconnect the subscriber.
const MAX_BACKOFF: Duration = Duration::from_secs(2);
const MIN_BACKOFF: Duration = Duration::from_millis(50);

/// Options of a [`RedisBackend`], from [`RedisBackend::builder`].
pub struct RedisBuilder {
    url: String,
    prefix: String,
    replay: Duration,
    batches: usize,
    logger: Arc<dyn Logger>,
}

impl RedisBuilder {
    /// How long, and at least how many batches, a channel's replay log keeps while it has
    /// listeners (Appendix A.3). Default: 2 minutes and 1,000 batches. A subscriber that
    /// reconnects replays up to `batches`.
    pub fn replay(mut self, window: Duration, batches: usize) -> Self {
        self.replay = window;
        self.batches = batches;
        self
    }

    /// Where reconnects and failed resyncs are logged
    /// (default: [`StderrLogger`](crate::StderrLogger)).
    pub fn logger(mut self, logger: impl Logger + 'static) -> Self {
        self.logger = Arc::new(logger);
        self
    }

    /// Connects to Redis and starts the subscriber connection. Fails if Redis can't be reached.
    pub async fn connect(self) -> Result<RedisBackend> {
        let client = redis::Client::open(self.url.as_str())?;
        let conn = client.get_connection_manager().await?;
        let (tx, rx) = mpsc::unbounded_channel();
        let inner = Arc::new(Inner {
            p: self.prefix,
            client,
            conn,
            publish: Script::new(PUBLISH),
            read: Script::new(READ),
            age: Script::new(AGE),
            window_ms: self.replay.as_millis().to_string(),
            batches: self.batches,
            logger: self.logger,
            tx,
            last: Mutex::default(),
            widened: Mutex::default(),
            next: AtomicU64::new(0),
            task: Mutex::new(None),
        });
        // The first subscriber connection is made here, so an unreachable Redis fails `connect`.
        let first = inner.subscriber().await?;
        let task = tokio::spawn(subscriber(Arc::downgrade(&inner), rx, first));
        *lock(&inner.task) = Some(task);
        Ok(RedisBackend { inner })
    }
}

/// The Redis channel backend of streaming Appendix A, for a stream tier of several
/// processes (and SDKs) on one Redis 7+ or Valkey primary:
///
/// ```no_run
/// # async fn f() -> viewdat::Result<()> {
/// use viewdat::{App, Catalog, RedisBackend, StreamOptions};
/// let backend = RedisBackend::connect("redis://127.0.0.1:6379", "viewdat").await?;
/// let app = App::new(Catalog::from_file("catalog.json")?)
///     .stream(StreamOptions::new().backend(backend.clone()))
///     .build();
/// // ... serve ...
/// app.drain_streams();
/// backend.close().await;
/// # Ok(()) }
/// ```
///
/// Set `maxmemory-policy noeviction` on the server (Appendix A.1). Redis Cluster isn't
/// supported: a publish touches two keys. Cheap to clone; clones share the connections.
/// Dropping the last clone stops the subscriber task.
#[derive(Clone)]
pub struct RedisBackend {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for RedisBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RedisBackend")
            .field("prefix", &self.inner.p)
            .finish_non_exhaustive()
    }
}

struct Inner {
    /// The key prefix `{p}`.
    p: String,
    client: redis::Client,
    conn: ConnectionManager,
    publish: Script,
    read: Script,
    age: Script,
    /// The replay window in milliseconds, as the publish script takes it.
    window_ms: String,
    /// The batches the replay log keeps at least, and the most a resubscribe replays.
    batches: usize,
    logger: Arc<dyn Logger>,
    tx: mpsc::UnboundedSender<Cmd>,
    /// The highest seq delivered (or read) per channel with local listeners; `None` until one is known.
    last: Mutex<HashMap<String, Option<u64>>>,
    widened: Mutex<HashMap<String, (Instant, Vec<String>)>>,
    next: AtomicU64,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Some(t) = lock(&self.task).take() {
            t.abort();
        }
    }
}

enum Cmd {
    Listen {
        channel: String,
        token: u64,
        deliver: Deliver,
        ack: oneshot::Sender<Result<()>>,
    },
    Unlisten {
        channel: String,
        token: u64,
    },
    /// Drops the subscriber connection, waits `pause`, and reconnects (resubscribing and replaying).
    #[cfg(feature = "test-util")]
    Reconnect {
        pause: Duration,
    },
    Close {
        ack: oneshot::Sender<()>,
    },
}

fn sha256_hex(s: &str) -> String {
    let d = Sha256::digest(s.as_bytes());
    d.iter().map(|b| format!("{b:02x}")).collect()
}

impl RedisBackend {
    /// Connects to Redis at `url` (`redis://host:port`) and starts the subscriber connection.
    /// `prefix` is `{p}` of Appendix A.2 (conventionally `viewdat`); every instance of one
    /// deployment uses the same one. Fails if Redis can't be reached.
    pub async fn connect(url: &str, prefix: impl Into<String>) -> Result<RedisBackend> {
        Self::builder(url, prefix).connect().await
    }

    /// Options for a backend: replay window and logger.
    pub fn builder(url: &str, prefix: impl Into<String>) -> RedisBuilder {
        RedisBuilder {
            url: url.to_owned(),
            prefix: prefix.into(),
            replay: Duration::from_secs(120),
            batches: 1000,
            logger: Arc::new(StderrLogger),
        }
    }

    /// Graceful close: unsubscribes everything and stops the subscriber task. Call it after
    /// [`AppHandle::drain_streams`](crate::AppHandle::drain_streams); publishing and the cache still work.
    pub async fn close(&self) {
        let (ack, done) = oneshot::channel();
        if self.inner.tx.send(Cmd::Close { ack }).is_ok() {
            let _ = done.await;
        }
    }

    /// Drops the subscriber connection and reconnects after `pause`, as if Redis had gone away
    /// (tests of the resubscribe path). Feature `test-util`.
    #[cfg(feature = "test-util")]
    pub fn reconnect_subscriber(&self, pause: Duration) {
        let _ = self.inner.tx.send(Cmd::Reconnect { pause });
    }
}

// ── Keys ────────────────────────────────────────────────────────────────────

impl Inner {
    fn seq_key(&self, channel: &str) -> String {
        format!("{}:seq:{channel}", self.p)
    }
    fn log_key(&self, channel: &str) -> String {
        format!("{}:log:{channel}", self.p)
    }
    fn ch_key(&self, channel: &str) -> String {
        format!("{}:ch:{channel}", self.p)
    }
    async fn subscriber(&self) -> Result<(redis::aio::PubSubSink, redis::aio::PubSubStream)> {
        Ok(answered(self.client.get_async_pubsub()).await?.split())
    }

    /// Runs the read script: the channel's current seq and, when `last` is known and within `max`, the batches after it.
    async fn read(
        &self,
        channel: &str,
        last: Option<u64>,
        max: usize,
    ) -> Result<(u64, Vec<PublishedBatch>)> {
        let r = self.read_raw(channel, last, max).await?;
        self.note(channel, r.0);
        Ok(r)
    }

    /// [`read`](Inner::read) without recording the seq.
    async fn read_raw(
        &self,
        channel: &str,
        last: Option<u64>,
        max: usize,
    ) -> Result<(u64, Vec<PublishedBatch>)> {
        let mut conn = self.conn.clone();
        let reply: Vec<Reply> = self
            .read
            .key(self.seq_key(channel))
            .key(self.log_key(channel))
            .arg(last.map_or(-1, |l| l as i64))
            .arg(max)
            .invoke_async(&mut conn)
            .await?;
        let bad = || Error::internal("the Redis read script answered something unexpected");
        let mut it = reply.into_iter();
        let cur = match it.next() {
            Some(Reply::Int(n)) if n >= 0 => n as u64,
            _ => return Err(bad()),
        };
        let channel: Arc<str> = Arc::from(channel);
        let text = |v: Option<Reply>| match v {
            Some(Reply::BulkString(b)) => String::from_utf8(b).ok(),
            _ => None,
        };
        let mut batches = Vec::new();
        while let Some(seq) = it.next() {
            let (Some(seq), Some(ops)) = (text(Some(seq)), text(it.next())) else {
                return Err(bad());
            };
            let seq = seq.parse().map_err(|_| bad())?;
            batches.push(PublishedBatch::new(channel.clone(), seq, ops));
        }
        Ok((cur, batches))
    }

    /// Until something is delivered, a resubscribe replays from the first baseline handed out.
    /// Later ones don't count: the channel's other listeners may be behind them, during an outage.
    fn note(&self, channel: &str, cur: u64) {
        if let Some(l) = lock(&self.last).get_mut(channel) {
            l.get_or_insert(cur);
        }
    }

    /// The channel's batches up to `seq` were delivered, or can't be.
    fn delivered(&self, channel: &str, seq: u64) {
        if let Some(l) = lock(&self.last).get_mut(channel) {
            *l = Some(l.map_or(seq, |l| l.max(seq)));
        }
    }

    async fn command<T: redis::FromRedisValue>(&self, cmd: &mut redis::Cmd) -> Result<T> {
        let mut conn = self.conn.clone();
        Ok(cmd.query_async(&mut conn).await?)
    }
}

// ── The subscriber task ─────────────────────────────────────────────────────

type Listeners = HashMap<String, Vec<(u64, Deliver)>>;

/// Owns the subscriber connection: serves subscribe and unsubscribe commands, routes
/// messages, and reconnects when the connection drops.
async fn subscriber(
    inner: Weak<Inner>,
    mut rx: mpsc::UnboundedReceiver<Cmd>,
    first: (redis::aio::PubSubSink, redis::aio::PubSubStream),
) {
    let mut listeners = Listeners::new();
    let mut conn = Some(first);
    let mut backoff = MIN_BACKOFF;
    #[cfg(feature = "test-util")]
    let mut pause = Duration::ZERO;
    loop {
        let Some(this) = inner.upgrade() else { return };
        let (mut sink, mut stream) = match conn.take() {
            Some(c) => c,
            None => {
                #[cfg(feature = "test-util")]
                tokio::time::sleep(std::mem::take(&mut pause)).await;
                match this.subscriber().await {
                    Ok(c) => c,
                    Err(e) => {
                        this.logger
                            .error(&format!("redis: reconnecting the subscriber failed: {e}"));
                        drop(this);
                        tokio::time::sleep(backoff).await;
                        backoff = (backoff * 2).min(MAX_BACKOFF);
                        continue;
                    }
                }
            }
        };
        // (Re)subscribe to every channel with listeners, awaiting each, then read what was missed.
        if let Err(e) = resubscribe(&this, &mut sink, &listeners).await {
            this.logger.error(&format!(
                "redis: resubscribing and replaying failed: {e}; retrying in {backoff:?}"
            ));
            drop(this);
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(MAX_BACKOFF);
            continue;
        }
        backoff = MIN_BACKOFF;
        let ch_prefix = format!("{}:ch:", this.p);
        drop(this);
        loop {
            tokio::select! {
                cmd = rx.recv() => {
                    let Some(cmd) = cmd else { return };
                    let Some(this) = inner.upgrade() else { return };
                    match cmd {
                        Cmd::Listen { channel, token, deliver, ack } => {
                            let fresh = !listeners.contains_key(&channel);
                            if fresh {
                                lock(&this.last).insert(channel.clone(), None);
                            }
                            listeners.entry(channel.clone()).or_default().push((token, deliver));
                            if fresh && let Err(e) = answered(sink.subscribe(this.ch_key(&channel))).await {
                                forget(&this, &mut listeners, &channel, token);
                                let _ = ack.send(Err(e));
                                break;
                            }
                            let _ = ack.send(Ok(()));
                        }
                        Cmd::Unlisten { channel, token } => {
                            if forget(&this, &mut listeners, &channel, token)
                                && answered(sink.unsubscribe(this.ch_key(&channel))).await.is_err()
                            {
                                break;
                            }
                        }
                        #[cfg(feature = "test-util")]
                        Cmd::Reconnect { pause: p } => {
                            pause = p;
                            break;
                        }
                        Cmd::Close { ack } => {
                            for channel in listeners.keys() {
                                if answered(sink.unsubscribe(this.ch_key(channel))).await.is_err() {
                                    break; // the connection is dropped, which unsubscribes too
                                }
                            }
                            lock(&this.last).clear();
                            let _ = ack.send(());
                            return;
                        }
                    }
                }
                msg = stream.next() => {
                    // The stream ends when the connection does.
                    let Some(msg) = msg else {
                        if let Some(this) = inner.upgrade() {
                            this.logger.warn("redis: the subscriber connection closed; reconnecting");
                        }
                        break;
                    };
                    let Some(this) = inner.upgrade() else { return };
                    dispatch(&this, &listeners, &ch_prefix, msg);
                }
            }
        }
    }
}

/// Removes a listener; true when it was the channel's last (so it is unsubscribed).
fn forget(inner: &Inner, listeners: &mut Listeners, channel: &str, token: u64) -> bool {
    let Some(list) = listeners.get_mut(channel) else {
        return false;
    };
    list.retain(|(t, _)| *t != token);
    if !list.is_empty() {
        return false;
    }
    listeners.remove(channel);
    lock(&inner.last).remove(channel);
    true
}

/// Appendix A.4, "Pub/sub is not durable": subscribe again (awaiting each), then read each
/// channel from the highest seq delivered and deliver what comes back. What can't be replayed
/// becomes a gap, which clients recover from.
async fn resubscribe(
    inner: &Arc<Inner>,
    sink: &mut redis::aio::PubSubSink,
    listeners: &Listeners,
) -> Result<()> {
    for channel in listeners.keys() {
        answered(sink.subscribe(inner.ch_key(channel))).await?;
    }
    // Reads run concurrently in chunks, so messages held on the new connection don't pile up behind them.
    let all: Vec<(&String, &Vec<(u64, Deliver)>)> = listeners.iter().collect();
    for chunk in all.chunks(100) {
        let reads = chunk.iter().map(|(channel, _)| {
            let last = lock(&inner.last).get(*channel).copied().flatten();
            inner.read_raw(channel, last, inner.batches)
        });
        for ((channel, list), r) in chunk.iter().zip(futures::future::join_all(reads).await) {
            let (cur, batches) = r.map_err(|e| {
                Error::internal(format!(
                    "reading the missed batches of {}: {e}",
                    quoted(channel)
                ))
            })?;
            for b in batches {
                deliver(inner, list, &b);
            }
            inner.delivered(channel, cur);
        }
    }
    Ok(())
}

fn dispatch(inner: &Arc<Inner>, listeners: &Listeners, ch_prefix: &str, msg: Msg) {
    let name = msg.get_channel_name();
    let Some(channel) = name.strip_prefix(ch_prefix) else {
        return;
    };
    let Some(list) = listeners.get(channel) else {
        return;
    };
    // `<seq>\n<ops JSON>`: split at the first line feed.
    let Ok(text) = std::str::from_utf8(msg.get_payload_bytes()) else {
        return;
    };
    let Some((seq, ops)) = text.split_once('\n') else {
        return;
    };
    let Ok(seq) = seq.parse::<u64>() else { return };
    inner.delivered(channel, seq);
    deliver(inner, list, &PublishedBatch::new(channel, seq, ops));
}

/// Calls a channel's listeners. One that panics mustn't end the subscriber task, which nothing would restart.
fn deliver(inner: &Inner, list: &[(u64, Deliver)], batch: &PublishedBatch) {
    for (_, d) in list {
        let call = AssertUnwindSafe(|| d(batch.clone()));
        if std::panic::catch_unwind(call).is_err() {
            inner.logger.error(&format!(
                "redis: a listener of channel {} panicked on seq {}",
                quoted(&batch.channel),
                batch.seq
            ));
        }
    }
}

// ── The trait ───────────────────────────────────────────────────────────────

impl ChannelBackend for RedisBackend {
    fn publish<'a>(&'a self, channel: &'a str, ops: String) -> BoxFuture<'a, Result<u64>> {
        async move {
            let i = &self.inner;
            let mut conn = i.conn.clone();
            let seq: u64 = i
                .publish
                .key(i.seq_key(channel))
                .key(i.log_key(channel))
                .arg(ops)
                .arg(i.ch_key(channel))
                .arg(&i.window_ms)
                .arg(i.batches)
                .invoke_async(&mut conn)
                .await?;
            Ok(seq)
        }
        .boxed()
    }

    fn seq<'a>(&'a self, channel: &'a str) -> BoxFuture<'a, Result<u64>> {
        async move { Ok(self.inner.read(channel, None, 0).await?.0) }.boxed()
    }

    fn age<'a>(&'a self, channel: &'a str) -> BoxFuture<'a, Result<Option<u64>>> {
        async move {
            let mut conn = self.inner.conn.clone();
            let age: i64 = self
                .inner
                .age
                .key(self.inner.log_key(channel))
                .invoke_async(&mut conn)
                .await?;
            Ok(u64::try_from(age).ok())
        }
        .boxed()
    }

    fn replay<'a>(
        &'a self,
        channel: &'a str,
        after: u64,
        limit: usize,
    ) -> BoxFuture<'a, Result<Option<Vec<PublishedBatch>>>> {
        async move {
            let (cur, batches) = self.inner.read(channel, Some(after), limit).await?;
            Ok(if !batches.is_empty() {
                Some(batches)
            } else if after == cur {
                Some(Vec::new())
            } else {
                None
            })
        }
        .boxed()
    }

    fn listen<'a>(&'a self, channel: &'a str, deliver: Deliver) -> BoxFuture<'a, Result<Unlisten>> {
        async move {
            let token = self.inner.next.fetch_add(1, Ordering::Relaxed);
            let (ack, done) = oneshot::channel();
            let closed = || Error::internal("the Redis backend is closed");
            self.inner
                .tx
                .send(Cmd::Listen {
                    channel: channel.to_owned(),
                    token,
                    deliver,
                    ack,
                })
                .map_err(|_| closed())?;
            let (tx, channel) = (self.inner.tx.clone(), channel.to_owned());
            let unlisten = move || {
                let _ = tx.send(Cmd::Unlisten { channel, token });
            };
            // Resolves when Redis confirmed the SUBSCRIBE, after a reconnect if it was down for a moment.
            let Ok(ack) = tokio::time::timeout(ANSWER, done).await else {
                unlisten(); // the subscriber may still get to it
                return Err(no_answer());
            };
            ack.map_err(|_| closed())??;
            Ok(Box::new(unlisten) as Unlisten)
        }
        .boxed()
    }

    fn expansion<'a>(
        &'a self,
        key: String,
        compute: BoxFuture<'static, String>,
    ) -> BoxFuture<'a, Result<Arc<str>>> {
        async move { Ok(Arc::from(self.inner.expansion(&key, compute).await)) }.boxed()
    }

    fn widenings<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Vec<String>>> {
        async move {
            let i = &self.inner;
            if let Some((at, v)) = lock(&i.widened).get(key)
                && at.elapsed() < Duration::from_secs(5)
            {
                return Ok(v.clone());
            }
            let h = sha256_hex(key);
            let dims: Vec<String> = i
                .command(redis::cmd("SMEMBERS").arg(format!("{}:widen:{h}", i.p)))
                .await?;
            lock(&i.widened).insert(key.to_owned(), (Instant::now(), dims.clone()));
            Ok(dims)
        }
        .boxed()
    }

    fn widen<'a>(&'a self, key: &'a str, dims: &'a [&'static str]) -> BoxFuture<'a, Result<()>> {
        async move {
            let i = &self.inner;
            let k = format!("{}:widen:{}", i.p, sha256_hex(key));
            let mut p = redis::pipe();
            p.cmd("SADD").arg(&k).arg(dims).ignore();
            p.cmd("PEXPIRE").arg(&k).arg(WIDEN_MS).ignore();
            let mut conn = i.conn.clone();
            p.query_async::<()>(&mut conn).await?;
            // The next planning of these sections reads it, without waiting out the cache.
            lock(&i.widened).remove(key);
            Ok(())
        }
        .boxed()
    }
}

// ── The shared expansion cache (Appendix A.5) ───────────────────────────────

impl Inner {
    /// `expansion(key, render)`: the cached value, or the one render of the whole tier (a lock, polled
    /// by the instances that don't hold it). Redis failing only costs the sharing: the instance renders its own.
    async fn expansion(&self, key: &str, mut render: BoxFuture<'static, String>) -> String {
        match self.shared_expansion(key, &mut render).await {
            Some(value) => value,
            None => render.await,
        }
    }

    /// The value of the whole tier. `None`, with `render` not run, when Redis fails or another instance's render takes
    /// too long.
    async fn shared_expansion(
        &self,
        key: &str,
        render: &mut BoxFuture<'static, String>,
    ) -> Option<String> {
        let h = sha256_hex(key);
        let (exp, lck) = (
            format!("{}:exp:{h}", self.p),
            format!("{}:lock:{h}", self.p),
        );
        let started = Instant::now();
        loop {
            if let Some(v) = self.get(&exp).await.ok()? {
                return Some(v);
            }
            if self.set_new(&lck, "1", LOCK_MS).await.ok()? {
                let unlock = Unlock::new(self.conn.clone(), lck.clone());
                // The winner may have stored its value and released the lock between our GET and our SET NX.
                if let Ok(Some(v)) = self.get(&exp).await {
                    unlock.release().await;
                    return Some(v);
                }
                let value = render.await;
                // Another writer was first: use what is there, so every instance sends the same bytes.
                let stored = match self.set_new(&exp, &value, EXPANSION_MS).await {
                    Ok(false) => self.get(&exp).await.ok().flatten(),
                    _ => None,
                };
                unlock.release().await;
                return Some(stored.unwrap_or(value));
            }
            // Another instance is rendering: poll for its value.
            loop {
                if started.elapsed() >= EXPANSION_WAIT {
                    return None;
                }
                tokio::time::sleep(EXPANSION_POLL).await;
                if let Some(v) = self.get(&exp).await.ok()? {
                    return Some(v);
                }
                // The lock is gone and the value is missing: the winner failed. Start again.
                let locked: i64 = self.command(redis::cmd("EXISTS").arg(&lck)).await.ok()?;
                if locked == 0 {
                    break;
                }
            }
        }
    }

    async fn get(&self, key: &str) -> Result<Option<String>> {
        self.command(redis::cmd("GET").arg(key)).await
    }

    /// `SET key value NX PX ms`: whether the key was new.
    async fn set_new(&self, key: &str, value: &str, ms: u32) -> Result<bool> {
        let set: Option<String> = self
            .command(
                redis::cmd("SET")
                    .arg(key)
                    .arg(value)
                    .arg("NX")
                    .arg("PX")
                    .arg(ms),
            )
            .await?;
        Ok(set.is_some())
    }
}

/// Releases the expansion lock when the render is dropped or panics (the `finally` of the
/// reference SDK): [`release`](Unlock::release) on the normal path, a spawned `DEL` otherwise.
struct Unlock {
    conn: ConnectionManager,
    key: String,
    armed: bool,
}

impl Unlock {
    fn new(conn: ConnectionManager, key: String) -> Unlock {
        Unlock {
            conn,
            key,
            armed: true,
        }
    }

    async fn release(mut self) {
        self.armed = false;
        let _: redis::RedisResult<i64> = redis::cmd("DEL")
            .arg(&self.key)
            .query_async(&mut self.conn)
            .await;
    }
}

impl Drop for Unlock {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (mut conn, key) = (self.conn.clone(), std::mem::take(&mut self.key));
        rt.spawn(async move {
            let _: redis::RedisResult<i64> =
                redis::cmd("DEL").arg(key).query_async(&mut conn).await;
        });
    }
}
