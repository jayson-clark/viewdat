//! The channel backend (streaming §2.1.1, §2.3): the only state the
//! stream tier shares. Everything that crosses it is a string or plain JSON,
//! so it can be carried between processes unchanged, as the Redis backend does
//! (feature `redis`; its keys and commands are in streaming, Appendix A).

use crate::error::Result;
use futures::FutureExt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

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
    /// (a jump is a gap clients recover from). A channel's first batch is 1, or, when the
    /// backend can't tell a new channel from one it forgot, about the current time in milliseconds
    /// (streaming §2.3).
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
    /// that listeners have run: [`MemoryBackend`](crate::MemoryBackend), when another thread is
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
