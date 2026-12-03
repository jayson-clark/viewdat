//! The channel backend (streaming §2.1.1, §2.3): the only state the
//! stream tier shares. Everything that crosses it is a string or plain JSON,
//! so a Redis or Postgres implementation can carry it unchanged:
//!
//! | Method        | Redis sketch                                               |
//! |---------------|------------------------------------------------------------|
//! | `publish`     | `INCR seq:{ch}`, `XADD replay:{ch}`, `PUBLISH ch:{ch}`      |
//! | `seq`         | `GET seq:{ch}`                                              |
//! | `replay`      | `XRANGE replay:{ch} (after +`                               |
//! | `listen`      | `SUBSCRIBE ch:{ch}` (one per channel per instance)          |
//! | `expansion`   | `GET exp:{key}`, else `SET lock NX PX`, compute, `SET`      |

use crate::error::Result;
use futures::FutureExt;
use futures::future::Shared;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;
use tokio::time::Instant;

/// A boxed, `Send` future: what the object-safe traits ([`ChannelBackend`],
/// [`DedupeStore`](crate::DedupeStore)) return. The same type as
/// `futures::future::BoxFuture`, so `.boxed()` produces one.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A published source batch as the backend stores and delivers it.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct PublishedBatch {
    /// The channel.
    pub channel: Arc<str>,
    /// Assigned by the backend: strictly increasing per channel. It may jump
    /// (a jump is a gap clients recover from); a channel's first batch is 1.
    pub seq: u64,
    /// The source ops, as a JSON array (they may contain section references).
    pub ops: Arc<str>,
}

impl PublishedBatch {
    /// A batch (for backends that carry batches across processes).
    pub fn new(channel: impl Into<Arc<str>>, seq: u64, ops: impl Into<Arc<str>>) -> Self {
        PublishedBatch {
            channel: channel.into(),
            seq,
            ops: ops.into(),
        }
    }
}

/// Receives a channel's batches on this instance, in seq order.
pub type Deliver = Arc<dyn Fn(PublishedBatch) + Send + Sync>;
/// Undoes a `listen`.
pub type Unlisten = Box<dyn FnOnce() + Send>;

/// Where seqs, replay buffers, and the expansion
/// cache live. Object safe: pass any implementation to
/// [`StreamOptions::backend`](crate::StreamOptions::backend).
pub trait ChannelBackend: Send + Sync + 'static {
    /// Assigns the channel's next seq, appends the batch to the channel's
    /// replay buffer, and delivers it to every instance listening to the
    /// channel, in seq order. Resolves with the seq. Seqs are strictly
    /// increasing per channel and may jump; a backend that lost a channel's
    /// seq must restart it above any seq it handed out (the Unix time in ms
    /// does), so clients see a gap and recover.
    ///
    /// The future resolving means the batch has its seq and is queued, not
    /// that listeners have run: [`MemoryBackend`], when another thread is
    /// already delivering, leaves delivery of this batch to it. Order per
    /// channel is kept either way.
    fn publish<'a>(&'a self, channel: &'a str, ops: String) -> BoxFuture<'a, Result<u64>>;
    /// The channel's current seq: 0 if it was never published to.
    fn seq<'a>(&'a self, channel: &'a str) -> BoxFuture<'a, Result<u64>>;
    /// The ms since the channel's last publish, or `None` when that is unknown or past the
    /// replay buffer's 2 minutes. A subscriber compares it with the age of its document, to
    /// know whether it missed a batch (streaming §2.2.1).
    fn age<'a>(&'a self, channel: &'a str) -> BoxFuture<'a, Result<Option<u64>>>;
    /// The batches after `after`, oldest first, when the replay buffer still
    /// holds every one of them and there are at most `limit` (empty when
    /// `after` is current). `None` when some were dropped, more than `limit`
    /// were missed, or `after` is ahead of the channel: the client then gets
    /// the baseline and recovers.
    fn replay<'a>(
        &'a self,
        channel: &'a str,
        after: u64,
        limit: usize,
    ) -> BoxFuture<'a, Result<Option<Vec<PublishedBatch>>>>;
    /// Starts delivering the channel's batches to this instance. The app calls
    /// it once per channel while at least one local connection is subscribed,
    /// and calls the returned function when the last one leaves. Batches
    /// published after it resolves must be delivered. `deliver` must not block.
    fn listen<'a>(&'a self, channel: &'a str, deliver: Deliver) -> BoxFuture<'a, Result<Unlisten>>;
    /// The shared expansion cache, keyed by `(channel, seq, variant)`: the
    /// cached value, or `compute` run once tier-wide while concurrent callers
    /// wait for it (single-flight). Values are opaque strings.
    fn expansion<'a>(
        &'a self,
        key: String,
        compute: BoxFuture<'static, String>,
    ) -> BoxFuture<'a, Result<Arc<str>>>;

    /// The dimensions earlier publishes of these sections were found to vary
    /// on, beyond their declarations (`locale`, `timezone`, `platform`,
    /// `catalog`, `user`), shared with every instance; `key` is the compact JSON
    /// array of the sorted section names. Default: none (Appendix A.6).
    fn widenings<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Vec<String>>> {
        let _ = key;
        futures::future::ready(Ok(Vec::new())).boxed()
    }

    /// Records dimensions for [`widenings`](ChannelBackend::widenings). Default: nothing.
    fn widen<'a>(&'a self, key: &'a str, dims: &'a [&'static str]) -> BoxFuture<'a, Result<()>> {
        let _ = (key, dims);
        futures::future::ready(Ok(())).boxed()
    }
}

// ── MemoryBackend ───────────────────────────────────────────────────────────

/// The in-process channel backend: the default, and enough for one stream
/// instance (or several apps in one process sharing it, as tests do). It is
/// single-process: behind a load balancer use sticky routing, or a shared
/// backend (Redis, Postgres) to run more than one stream process.
///
/// **Retention.** While a channel has listeners, its replay
/// buffer keeps a batch while it is among the last `batches` or younger than
/// `ttl`, whichever keeps more, and never more than `max` (defaults: 1,000
/// batches, 2 minutes, 100,000). Once nobody listens, the sweep keeps only the
/// `ttl` window. A channel with neither listeners nor batches keeps only its seq,
/// in an LRU of at most `seqs` channels (default 1,000,000); a channel that
/// was never published to is forgotten at once. A channel whose seq was
/// evicted restarts at the current Unix time in ms, above any seq it had, so
/// returning clients see a gap and recover. A sweep runs every 30 s (on the
/// tokio runtime that first uses the backend; [`MemoryBackend::sweep`] runs one now).
///
/// Its expansion cache keeps entries for 30 s, at most 10,000.
///
/// `publish` never blocks on another publish: batches are queued in seq order
/// and delivered by whichever caller is not already delivering, so a listener
/// may publish from inside `deliver` (re-entrantly) without deadlocking.
/// Because of that, `publish(..).await` is **not a delivery barrier**: when
/// another thread is already delivering, it returns once the batch is
/// queued (seq assigned), and that thread delivers it, still in seq order per
/// channel. Wait on the listener's effect, not on `publish`, to see delivery.
#[derive(Clone)]
pub struct MemoryBackend {
    inner: Arc<Mutex<Mem>>,
    ret: Retention,
}

/// The limits the sweep and the log bookkeeping apply (`Copy`, so the
/// sweeper task carries its own).
#[derive(Clone, Copy)]
struct Retention {
    keep_batches: usize,
    keep_for: Duration,
    max_batches: usize,
    max_seqs: usize,
    cache_ttl: Duration,
    cache_max: usize,
}

impl std::fmt::Debug for MemoryBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MemoryBackend")
            .field("stats", &self.stats())
            .finish_non_exhaustive()
    }
}

type Value = Shared<BoxFuture<'static, Arc<str>>>;

/// How often the sweeper runs.
const SWEEP_EVERY: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Mem {
    /// Channels with listeners or retained batches.
    logs: HashMap<Arc<str>, Log>,
    /// Channels with neither: only their seq, with an LRU stamp.
    seqs: HashMap<Arc<str>, (u64, u64)>,
    /// `seqs` keys in use order, with the stamp they had then (stale ones are skipped).
    seq_order: VecDeque<(Arc<str>, u64)>,
    /// Whether any seq was ever evicted: an unknown channel may then be a returning one.
    evicted: bool,
    cache: HashMap<String, (Instant, u64, Value)>,
    /// Cache keys in insertion order, with the entry's generation.
    order: VecDeque<(String, u64)>,
    next: u64,
    /// Batches assigned a seq and waiting to be delivered, in publish order.
    deliveries: VecDeque<(PublishedBatch, Vec<Deliver>)>,
    /// Whether some caller is delivering `deliveries`.
    delivering: bool,
    sweeper: bool,
}

struct Log {
    seq: u64,
    /// Retained batches, oldest first, with their publish times.
    batches: VecDeque<(PublishedBatch, Instant)>,
    listeners: Vec<(u64, Deliver)>,
}

/// Diagnostics of a [`MemoryBackend`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub struct MemoryStats {
    /// Channels with listeners or retained batches.
    pub channels: usize,
    /// Channels remembered by their seq alone.
    pub seq_only: usize,
    /// Retained batches, all channels.
    pub retained: usize,
    /// Listeners, all channels.
    pub listeners: usize,
    /// Expansion cache entries.
    pub cached: usize,
}

impl Default for MemoryBackend {
    fn default() -> Self {
        MemoryBackend::new()
    }
}

/// The current Unix time in ms: the restart seq of a channel whose seq was evicted.
fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(1, |d| d.as_millis() as u64)
}

impl MemoryBackend {
    /// A backend with the default retention.
    pub fn new() -> Self {
        MemoryBackend {
            inner: Arc::default(),
            ret: Retention {
                keep_batches: 1000,
                keep_for: Duration::from_secs(120),
                max_batches: 100_000,
                max_seqs: 1_000_000,
                cache_ttl: Duration::from_secs(30),
                cache_max: 10_000,
            },
        }
    }

    /// Replay retention while a channel has listeners: the last `batches` or
    /// those younger than `ttl`, whichever keeps more, never more than `max`
    /// (raised to `batches`). Without listeners, only `ttl` counts.
    pub fn replay_retention(mut self, batches: usize, ttl: Duration, max: usize) -> Self {
        self.ret.keep_batches = batches;
        self.ret.keep_for = ttl;
        self.ret.max_batches = max.max(batches);
        self
    }

    /// Most idle channels remembered by their seq alone (an LRU). Default 1,000,000.
    pub fn max_seqs(mut self, n: usize) -> Self {
        self.ret.max_seqs = n;
        self
    }

    /// Expansion cache: entries live `ttl`, at most `max` of them.
    pub fn expansion_cache(mut self, ttl: Duration, max: usize) -> Self {
        self.ret.cache_ttl = ttl;
        self.ret.cache_max = max;
        self
    }

    fn lock(&self) -> MutexGuard<'_, Mem> {
        crate::util::lock(&self.inner)
    }

    /// Diagnostics.
    pub fn stats(&self) -> MemoryStats {
        let m = self.lock();
        MemoryStats {
            channels: m.logs.len(),
            seq_only: m.seqs.len(),
            retained: m.logs.values().map(|l| l.batches.len()).sum(),
            listeners: m.logs.values().map(|l| l.listeners.len()).sum(),
            cached: m.cache.len(),
        }
    }

    /// Runs a sweep now: channels without listeners drop batches past the
    /// window, those left with no batches keep only their seq, and expired
    /// expansion-cache entries go.
    pub fn sweep(&self) {
        self.ret.sweep(&mut self.lock());
    }

    /// Starts the 30 s sweeper on the current tokio runtime, once.
    fn start_sweeper(&self, m: &mut Mem) {
        if m.sweeper {
            return;
        }
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };
        m.sweeper = true;
        let weak: Weak<Mutex<Mem>> = Arc::downgrade(&self.inner);
        let ret = self.ret;
        rt.spawn(async move {
            let mut tick = tokio::time::interval_at(Instant::now() + SWEEP_EVERY, SWEEP_EVERY);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                ret.sweep(&mut inner.lock().unwrap_or_else(|e| e.into_inner()));
            }
        });
    }

    /// Delivers queued batches unless another caller already is (it will deliver ours).
    fn deliver_queued(&self) {
        let mut m = self.lock();
        if m.delivering {
            return;
        }
        m.delivering = true;
        drop(m);
        self.deliver_batches(MAX_DELIVERIES);
    }

    /// Delivers until nothing is queued. After `max` batches a task takes over, so a publisher
    /// isn't kept delivering what others publish meanwhile.
    fn deliver_batches(&self, max: usize) {
        let mut m = self.lock();
        for _ in 0..max {
            let Some((batch, listeners)) = m.deliveries.pop_front() else {
                m.delivering = false;
                return;
            };
            drop(m);
            let mut reset = Reset(Some(self.clone()));
            for deliver in listeners {
                deliver(batch.clone());
            }
            reset.0 = None;
            m = self.lock();
        }
        drop(m);
        let mut reset = Reset(Some(self.clone()));
        match tokio::runtime::Handle::try_current() {
            Ok(rt) => drop(rt.spawn(async move {
                if let Some(this) = reset.0.take() {
                    this.deliver_batches(MAX_DELIVERIES);
                }
            })),
            Err(_) => self.deliver_batches(usize::MAX),
        }
    }
}

/// Most batches one publisher delivers before a task takes over.
const MAX_DELIVERIES: usize = 64;

/// Dropped only by a panicking listener, or with a runtime that shuts down: lets the next
/// publish deliver.
struct Reset(Option<MemoryBackend>);
impl Drop for Reset {
    fn drop(&mut self) {
        if let Some(b) = &self.0 {
            b.lock().delivering = false;
        }
    }
}

impl ChannelBackend for MemoryBackend {
    fn publish<'a>(&'a self, channel: &'a str, ops: String) -> BoxFuture<'a, Result<u64>> {
        let seq = {
            let mut m = self.lock();
            self.start_sweeper(&mut m);
            let now = Instant::now();
            let l = self.ret.log(&mut m, channel);
            l.seq += 1;
            let batch = PublishedBatch {
                channel: Arc::from(channel),
                seq: l.seq,
                ops: Arc::from(ops),
            };
            l.batches.push_back((batch.clone(), now));
            self.ret.prune(l, now, false);
            let listeners: Vec<Deliver> = l.listeners.iter().map(|(_, d)| d.clone()).collect();
            let seq = batch.seq;
            if !listeners.is_empty() {
                m.deliveries.push_back((batch, listeners));
            }
            seq
        };
        self.deliver_queued();
        futures::future::ready(Ok(seq)).boxed()
    }

    fn seq<'a>(&'a self, channel: &'a str) -> BoxFuture<'a, Result<u64>> {
        let mut m = self.lock();
        let seq = match m.logs.get(channel) {
            Some(l) => l.seq,
            None => self.ret.idle_seq(&mut m, channel, true),
        };
        futures::future::ready(Ok(seq)).boxed()
    }

    fn age<'a>(&'a self, channel: &'a str) -> BoxFuture<'a, Result<Option<u64>>> {
        let m = self.lock();
        let last = m.logs.get(channel).and_then(|l| l.batches.back());
        let age = last.map(|(_, at)| at.elapsed().as_millis() as u64);
        futures::future::ready(Ok(age)).boxed()
    }

    fn replay<'a>(
        &'a self,
        channel: &'a str,
        after: u64,
        limit: usize,
    ) -> BoxFuture<'a, Result<Option<Vec<PublishedBatch>>>> {
        let mut m = self.lock();
        let current = match m.logs.get(channel) {
            Some(l) => l.seq,
            None => self.ret.idle_seq(&mut m, channel, true),
        };
        let r = if after > current {
            None
        } else if after == current {
            Some(Vec::new())
        } else if current - after > limit as u64 {
            None
        } else {
            match m.logs.get_mut(channel) {
                None => None,
                Some(l) => {
                    self.ret.prune(l, Instant::now(), false);
                    match l.batches.front() {
                        Some((oldest, _)) if after + 1 >= oldest.seq => {
                            let skip = (after + 1 - oldest.seq) as usize;
                            Some(
                                l.batches
                                    .iter()
                                    .skip(skip)
                                    .map(|(b, _)| b.clone())
                                    .collect(),
                            )
                        }
                        _ => None,
                    }
                }
            }
        };
        futures::future::ready(Ok(r)).boxed()
    }

    fn listen<'a>(&'a self, channel: &'a str, deliver: Deliver) -> BoxFuture<'a, Result<Unlisten>> {
        let mut m = self.lock();
        self.start_sweeper(&mut m);
        m.next += 1;
        let token = m.next;
        self.ret
            .log(&mut m, channel)
            .listeners
            .push((token, deliver));
        let this = self.clone();
        let channel = channel.to_owned();
        let un: Unlisten = Box::new(move || {
            let mut m = this.lock();
            let Some(l) = m.logs.get_mut(channel.as_str()) else {
                return;
            };
            l.listeners.retain(|(t, _)| *t != token);
            if l.listeners.is_empty() {
                this.ret.prune(l, Instant::now(), false);
                if l.batches.is_empty() {
                    this.ret.retire(&mut m, &channel);
                }
            }
        });
        futures::future::ready(Ok(un)).boxed()
    }

    fn expansion<'a>(
        &'a self,
        key: String,
        compute: BoxFuture<'static, String>,
    ) -> BoxFuture<'a, Result<Arc<str>>> {
        let now = Instant::now();
        let mut m = self.lock();
        if let Some((at, _, v)) = m.cache.get(&key) {
            if now.duration_since(*at) < self.ret.cache_ttl {
                let v = v.clone();
                drop(m);
                return v.map(Ok).boxed();
            }
            m.cache.remove(&key);
        }
        let value: Value = compute.map(Arc::from).boxed().shared();
        m.next += 1;
        let generation = m.next;
        m.cache
            .insert(key.clone(), (now, generation, value.clone()));
        m.order.push_back((key, generation));
        while m.cache.len() > self.ret.cache_max {
            let Some((k, g)) = m.order.pop_front() else {
                break;
            };
            if m.cache.get(&k).is_some_and(|(_, eg, _)| *eg == g) {
                m.cache.remove(&k);
            }
        }
        // Keys replaced or expired leave stale entries in `order`; compact it now and then.
        if m.order.len() > 2 * m.cache.len() + 1024 {
            let Mem { order, cache, .. } = &mut *m;
            order.retain(|(k, g)| cache.get(k).is_some_and(|(_, eg, _)| eg == g));
        }
        drop(m);
        value.map(Ok).boxed()
    }
}

impl Retention {
    /// Drops batches outside the retention: those both outside the last
    /// `batches` and older than `ttl` (and anything past `max`); in a sweep
    /// (`idle`) of a channel nobody listens to, everything older than `ttl`.
    fn prune(&self, l: &mut Log, now: Instant, idle: bool) {
        let old = |l: &Log| {
            l.batches
                .front()
                .is_some_and(|(_, t)| now.duration_since(*t) >= self.keep_for)
        };
        if idle && l.listeners.is_empty() {
            while l.batches.len() > self.max_batches || old(l) {
                l.batches.pop_front();
            }
            return;
        }
        while l.batches.len() > self.keep_batches && (l.batches.len() > self.max_batches || old(l))
        {
            l.batches.pop_front();
        }
    }

    /// One sweep over `m`.
    fn sweep(&self, m: &mut Mem) {
        let now = Instant::now();
        let idle: Vec<Arc<str>> = m
            .logs
            .iter()
            .filter(|(_, l)| l.listeners.is_empty())
            .map(|(k, _)| k.clone())
            .collect();
        for ch in idle {
            let empty = {
                let l = m.logs.get_mut(&ch).expect("listed");
                self.prune(l, now, true);
                l.batches.is_empty()
            };
            if empty {
                self.retire(m, &ch);
            }
        }
        let ttl = self.cache_ttl;
        m.cache
            .retain(|_, (at, _, _)| now.duration_since(*at) < ttl);
        let Mem { order, cache, .. } = &mut *m;
        order.retain(|(k, g)| cache.get(k).is_some_and(|(_, eg, _)| eg == g));
    }

    /// Moves an idle, empty channel to the seq-only LRU (or forgets it if it was never published to).
    fn retire(&self, m: &mut Mem, ch: &str) {
        let Some((name, l)) = m.logs.remove_entry(ch) else {
            return;
        };
        if l.seq == 0 {
            return;
        }
        self.remember(m, name, l.seq);
    }

    fn remember(&self, m: &mut Mem, name: Arc<str>, seq: u64) {
        m.next += 1;
        let stamp = m.next;
        m.seqs.insert(name.clone(), (seq, stamp));
        m.seq_order.push_back((name, stamp));
        while m.seqs.len() > self.max_seqs {
            let Some((k, st)) = m.seq_order.pop_front() else {
                break;
            };
            if m.seqs.get(&k).is_some_and(|(_, s)| *s == st) {
                m.seqs.remove(&k);
                m.evicted = true;
            }
        }
        if m.seq_order.len() > 2 * m.seqs.len() + 1024 {
            let Mem {
                seq_order, seqs, ..
            } = m;
            seq_order.retain(|(k, st)| seqs.get(k).is_some_and(|(_, s)| s == st));
        }
    }

    /// The seq of a channel the backend holds no log for: remembered, else
    /// (after an eviction, when it may be a returning channel) the Unix time
    /// in ms, else 0. `materialize` records the restart seq.
    fn idle_seq(&self, m: &mut Mem, channel: &str, materialize: bool) -> u64 {
        if let Some((seq, _)) = m.seqs.get(channel) {
            return *seq;
        }
        if !m.evicted {
            return 0;
        }
        let seq = unix_ms();
        if materialize {
            self.remember(m, Arc::from(channel), seq);
        }
        seq
    }

    /// The channel's log, created from its remembered (or restart) seq.
    fn log<'a>(&self, m: &'a mut Mem, channel: &str) -> &'a mut Log {
        if !m.logs.contains_key(channel) {
            let seq = match m.seqs.remove(channel) {
                Some((seq, _)) => seq,
                None => self.idle_seq(m, channel, false),
            };
            m.logs.insert(
                Arc::from(channel),
                Log {
                    seq,
                    batches: VecDeque::new(),
                    listeners: Vec::new(),
                },
            );
        }
        m.logs.get_mut(channel).expect("inserted")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block<T>(f: BoxFuture<'_, T>) -> T {
        f.now_or_never()
            .expect("the memory backend answers at once")
    }

    #[test]
    fn idle_channels_keep_only_their_seq_and_never_published_ones_are_forgotten() {
        let b = MemoryBackend::new();
        let un = block(b.listen("never", Arc::new(|_| {}))).unwrap();
        un();
        assert_eq!(
            b.stats().channels,
            0,
            "a never-published channel is forgotten at once"
        );
        assert_eq!(b.stats().seq_only, 0);

        let un = block(b.listen("cart/u1", Arc::new(|_| {}))).unwrap();
        assert_eq!(block(b.publish("cart/u1", "[]".into())).unwrap(), 1);
        un();
        // Without listeners, batches are kept for the window only.
        assert_eq!(b.stats().retained, 1);
        let b2 = b.clone().replay_retention(1000, Duration::ZERO, 100_000);
        b2.sweep();
        let s = b.stats();
        assert_eq!((s.channels, s.seq_only, s.retained), (0, 1, 0));
        assert_eq!(block(b.seq("cart/u1")).unwrap(), 1);
        assert_eq!(block(b.publish("cart/u1", "[]".into())).unwrap(), 2);
    }

    #[test]
    fn an_evicted_channel_restarts_above_every_seq_it_had() {
        let b = MemoryBackend::new()
            .max_seqs(1)
            .replay_retention(1000, Duration::ZERO, 100_000);
        for ch in ["a", "b"] {
            block(b.publish(ch, "[]".into())).unwrap();
            b.sweep();
        }
        // "a" was evicted from the LRU by "b".
        assert_eq!(b.stats().seq_only, 1);
        let restart = block(b.seq("a")).unwrap();
        assert!(restart > 1_700_000_000_000, "{restart}");
        assert_eq!(block(b.publish("a", "[]".into())).unwrap(), restart + 1);
        // A replay from the old seq is a gap, not a replay.
        assert_eq!(block(b.replay("a", 1, 1000)).unwrap(), None);
    }

    #[test]
    fn replay_is_capped_by_the_limit() {
        let b = MemoryBackend::new();
        let _un = block(b.listen("c", Arc::new(|_| {}))).unwrap();
        for _ in 0..5 {
            block(b.publish("c", "[]".into())).unwrap();
        }
        assert_eq!(
            block(b.replay("c", 2, 3)).unwrap().map(|v| v.len()),
            Some(3)
        );
        assert_eq!(block(b.replay("c", 1, 3)).unwrap(), None);
    }

    #[test]
    fn a_listener_may_publish_reentrantly_and_order_is_kept() {
        let b = MemoryBackend::new();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (b2, s2) = (b.clone(), seen.clone());
        let _un = block(b.listen(
            "c",
            Arc::new(move |batch: PublishedBatch| {
                s2.lock().unwrap().push(batch.seq);
                if batch.seq == 1 {
                    // Would deadlock with a lock held across delivery.
                    assert_eq!(block(b2.publish("c", "[]".into())).unwrap(), 2);
                }
            }),
        ))
        .unwrap();
        block(b.publish("c", "[]".into())).unwrap();
        assert_eq!(*seen.lock().unwrap(), vec![1, 2]);
    }

    /// `publish` is not a delivery barrier across threads, but publishes made
    /// by concurrent threads are delivered in seq order, none lost.
    #[test]
    fn concurrent_publishers_deliver_in_seq_order() {
        const THREADS: usize = 4;
        const EACH: usize = 500;
        let b = MemoryBackend::new();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s2 = seen.clone();
        let _un = block(b.listen(
            "c",
            Arc::new(move |batch: PublishedBatch| s2.lock().unwrap().push(batch.seq)),
        ))
        .unwrap();
        std::thread::scope(|scope| {
            for _ in 0..THREADS {
                scope.spawn(|| {
                    for _ in 0..EACH {
                        block(b.publish("c", "[]".into())).unwrap();
                    }
                });
            }
        });
        // Every publisher has returned, so nobody is delivering: all queued batches were delivered.
        let seen = seen.lock().unwrap();
        let want: Vec<u64> = (1..=(THREADS * EACH) as u64).collect();
        assert_eq!(*seen, want);
    }
}
