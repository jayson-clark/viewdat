//! Stream options, delivery info, and metrics.

use super::*;

/// Called after each published batch is delivered on this instance.
pub type OnDelivered = Arc<dyn Fn(&DeliveryInfo) + Send + Sync>;

/// Live channel options: `App::stream(StreamOptions::new().ping_interval(..))`.
///
/// The limits bound what one request, user, or process can make
/// this instance hold; every one is configurable.
#[derive(Clone)]
#[must_use]
pub struct StreamOptions {
    pub(crate) backend: Option<Arc<dyn ChannelBackend>>,
    pub(crate) retry: Duration,
    pub(crate) recovery_window: Duration,
    pub(crate) ping_interval: Duration,
    pub(crate) max_buffered_bytes: usize,
    pub(crate) compress: Option<bool>,
    pub(crate) on_delivered: Option<OnDelivered>,
    pub(crate) max_channels_per_connection: usize,
    pub(crate) max_connections_per_user: usize,
    pub(crate) max_connections: usize,
    pub(crate) max_concurrent_renders: usize,
    pub(crate) max_replay: usize,
    pub(crate) max_connection_age: Duration,
    pub(crate) max_pending_deliveries: usize,
}

impl std::fmt::Debug for StreamOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StreamOptions")
            .field("backend", &self.backend.is_some())
            .field("retry", &self.retry)
            .field("recovery_window", &self.recovery_window)
            .field("ping_interval", &self.ping_interval)
            .field("max_buffered_bytes", &self.max_buffered_bytes)
            .field("compress", &self.compress)
            .field("on_delivered", &self.on_delivered.is_some())
            .field(
                "max_channels_per_connection",
                &self.max_channels_per_connection,
            )
            .field("max_connections_per_user", &self.max_connections_per_user)
            .field("max_connections", &self.max_connections)
            .field("max_concurrent_renders", &self.max_concurrent_renders)
            .field("max_replay", &self.max_replay)
            .field("max_connection_age", &self.max_connection_age)
            .field("max_pending_deliveries", &self.max_pending_deliveries)
            .finish()
    }
}

impl Default for StreamOptions {
    fn default() -> Self {
        StreamOptions {
            backend: None,
            retry: Duration::from_millis(1000),
            recovery_window: Duration::from_millis(3000),
            ping_interval: Duration::from_secs(20),
            max_buffered_bytes: 1 << 20,
            compress: None,
            on_delivered: None,
            max_channels_per_connection: 100,
            max_connections_per_user: 10,
            max_connections: 10_000,
            max_concurrent_renders: 100,
            max_replay: 1000,
            max_connection_age: Duration::from_secs(60 * 60),
            max_pending_deliveries: 1000,
        }
    }
}

impl StreamOptions {
    /// The defaults.
    pub fn new() -> Self {
        StreamOptions::default()
    }
    /// Where seqs, replay buffers, and the expansion cache live. Default: a
    /// [`MemoryBackend`](crate::MemoryBackend). Apps share a backend by each taking a clone of it.
    pub fn backend(mut self, backend: impl ChannelBackend) -> Self {
        self.backend = Some(Arc::new(backend));
        self
    }
    /// The SSE `retry:` value: the client's reconnect backoff base (streaming §2.5). Default 1 s.
    pub fn retry(mut self, retry: Duration) -> Self {
        self.retry = retry;
        self
    }
    /// `recoveryWindow` in the hello (streaming §2.5). Default 3 s (then omitted from the hello).
    pub fn recovery_window(mut self, window: Duration) -> Self {
        self.recovery_window = window;
        self
    }
    /// A `: ping` comment is sent on connections idle this long. Default 20 s.
    pub fn ping_interval(mut self, interval: Duration) -> Self {
        self.ping_interval = interval;
        self
    }
    /// A connection whose client has this many bytes unread is closed at once,
    /// its queued bytes dropped; it reconnects and replays. Several batches queued behind the
    /// connection's initial messages (a slow `authorize`, a long replay) count too, as published.
    /// Default 1 MiB.
    pub fn max_buffered_bytes(mut self, n: usize) -> Self {
        self.max_buffered_bytes = n;
        self
    }
    /// Shared-history gzip on connections whose client accepts gzip (streaming §2.6). Default: the app's `compress`.
    pub fn compress(mut self, on: bool) -> Self {
        self.compress = Some(on);
        self
    }
    /// Called after each published batch is delivered on this instance (`viewdat_channel_renders_per_publish`).
    pub fn on_delivered(mut self, f: impl Fn(&DeliveryInfo) + Send + Sync + 'static) -> Self {
        self.on_delivered = Some(Arc::new(f));
        self
    }
    /// Channels one connection may hold (fixed at connect). Each channel past it is reported, in
    /// request order, as `too_many_channels`. Default 100.
    pub fn max_channels_per_connection(mut self, n: usize) -> Self {
        self.max_channels_per_connection = n;
        self
    }
    /// Open connections per user identity on this instance; a new one gets
    /// `429 too_many_connections`. Anonymous connections aren't counted. Default 10.
    pub fn max_connections_per_user(mut self, n: usize) -> Self {
        self.max_connections_per_user = n;
        self
    }
    /// Open connections on this instance; a new one gets `503 overloaded`
    /// with `Retry-After: 5`. Default 10,000.
    pub fn max_connections(mut self, n: usize) -> Self {
        self.max_connections = n;
        self
    }
    /// Published batches with sections rendering at once on this instance; later renders wait their turn,
    /// in order, which doesn't count toward the 10 s a section may take. Default 100.
    pub fn max_concurrent_renders(mut self, n: usize) -> Self {
        self.max_concurrent_renders = n.clamp(1, tokio::sync::Semaphore::MAX_PERMITS);
        self
    }
    /// Most batches replayed per channel on a reconnect; a client that missed
    /// more gets the baseline and recovers. Default 1,000.
    pub fn max_replay(mut self, n: usize) -> Self {
        self.max_replay = n;
        self
    }
    /// A connection is closed after this long, times a random factor in
    /// [0.9, 1.0), so a revoked session stops streaming; the client reconnects
    /// with `Last-Event-ID`, which re-runs `auth` and `authorize`. Default 1 h;
    /// `Duration::ZERO` turns it off.
    pub fn max_connection_age(mut self, age: Duration) -> Self {
        self.max_connection_age = age;
        self
    }
    /// Fan-out backpressure: while more than this many published batches are
    /// still rendering or waiting to be written on this instance, `publish`
    /// waits before it resolves (a publish from inside a channel render never
    /// waits). Default 1,000.
    pub fn max_pending_deliveries(mut self, n: usize) -> Self {
        self.max_pending_deliveries = n.max(1);
        self
    }
}

/// One delivered batch, for [`StreamOptions::on_delivered`].
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct DeliveryInfo {
    /// The channel.
    pub channel: String,
    /// The batch's seq.
    pub seq: u64,
    /// Variants rendered on this instance for this batch (shared-cache hits aren't renders).
    pub renders: u32,
    /// Distinct variants among this instance's subscribers.
    pub variants: usize,
    /// Connections the batch was written to.
    pub subscribers: usize,
    /// From receiving the batch to the last write.
    pub elapsed: Duration,
}

/// Renders per delivered batch: count, sum, and max.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct RendersPerPublish {
    /// Delivered batches.
    pub count: u64,
    /// Renders, summed over them.
    pub sum: u64,
    /// The most renders of one batch.
    pub max: u64,
}

/// Counters of this instance's stream tier (docs/guide/performance.md, Measuring).
/// Monotonic except `connections`, `channels`, `pending_deliveries`, and `histories`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct StreamMetrics {
    /// Open stream connections.
    pub connections: usize,
    /// Channels with at least one local subscriber.
    pub channels: usize,
    /// Stream connections opened.
    pub connects: u64,
    /// Connections opened with a `Last-Event-ID` (reconnects).
    pub reconnects: u64,
    /// Channels in a `Last-Event-ID` answered from the replay buffer.
    pub replay_hits: u64,
    /// Channels in a `Last-Event-ID` answered with a baseline.
    pub replay_misses: u64,
    /// Published batches delivered to local subscribers.
    pub deliveries: u64,
    /// Channel expansions rendered here.
    pub renders: u64,
    /// Renders per delivered batch (`viewdat_channel_renders_per_publish`).
    pub renders_per_publish: RendersPerPublish,
    /// Connections closed at `max_buffered_bytes`: their client stopped reading, or too much was
    /// queued behind their initial messages.
    pub slow_closed: u64,
    /// Connections closed at `max_connection_age`.
    pub age_closed: u64,
    /// Connections refused by a limit or shutdown (`429`/`503`).
    pub refused: u64,
    /// Published batches still rendering or waiting to be written.
    pub pending_deliveries: usize,
    /// Gzip connections currently holding compression history (idle ones forget it; streaming §2.6).
    pub histories: usize,
}
