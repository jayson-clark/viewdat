//! One open SSE connection: its subscriptions, outgoing queue, and body.

use super::*;

/// Per-channel subscription state on a connection.
pub(super) struct Sub {
    /// Highest seq sent (or announced) for this channel on this connection.
    pub(super) baseline: u64,
    /// Batches that arrived before the channel's initial message was written; `None` once live.
    pub(super) queue: Option<Vec<PublishedBatch>>,
}

/// The bytes waiting for the client, and the gzip state.
pub(super) struct Out {
    pub(super) queue: VecDeque<Bytes>,
    pub(super) backlog: usize,
    pub(super) waker: Option<Waker>,
    pub(super) closed: bool,
    #[cfg(feature = "compression")]
    pub(super) gzip: Option<crate::compress::SseGzip>,
    pub(super) last_write: Instant,
}

impl Out {
    /// Drops everything queued (and the gzip state): the body ends at once.
    pub(super) fn drop_queued(&mut self) {
        self.queue.clear();
        self.backlog = 0;
        #[cfg(feature = "compression")]
        {
            self.gzip = None;
        }
    }
}

/// The variant dimensions in canonical order, with their names.
pub(super) const DIMS: [(Dimension, &str); 5] = [
    (Dimension::Locale, "locale"),
    (Dimension::Timezone, "timezone"),
    (Dimension::Platform, "platform"),
    (Dimension::Catalog, "catalog"),
    (Dimension::User, "user"),
];

/// One open stream.
pub(crate) struct Conn {
    pub(crate) id: u64,
    /// The user's identity (`""`: anonymous), for the per-user connection count.
    pub(super) identity: String,
    /// The stream request's context: subscribers' batches are expanded with it.
    pub(crate) ctx: Ctx,
    /// The connection's value per variant dimension (JSON strings), in `DIMS` order.
    pub(super) parts: [String; 5],
    /// Variant key per dimension set (bit set).
    pub(super) keys: Mutex<HashMap<u8, Arc<str>>>,
    pub(super) subs: Mutex<Subs>,
    pub(super) out: Mutex<Out>,
    pub(super) closed: AtomicBool,
    /// The `max_connection_age` timer.
    pub(super) age_timer: Mutex<Option<tokio::task::AbortHandle>>,
}

/// A connection's subscriptions by channel.
pub(super) type Subs = HashMap<Arc<str>, Sub>;

impl Conn {
    /// Keeps the age timer so `close` can abort it. Checked again after
    /// storing: a `close` before the store found no timer to abort.
    pub(super) fn store_age_timer(&self, timer: tokio::task::AbortHandle) {
        *lock(&self.age_timer) = Some(timer);
        if self.is_closed()
            && let Some(t) = lock(&self.age_timer).take()
        {
            t.abort();
        }
    }

    /// The key of this connection's variant for a batch varying on `dims`.
    pub(super) fn variant_key(&self, dims: u8) -> Arc<str> {
        let mut keys = lock(&self.keys);
        if let Some(k) = keys.get(&dims) {
            return k.clone();
        }
        let mut k = String::new();
        for (i, (v, name)) in DIMS.iter().enumerate() {
            if dims & dimension_bit(*v) != 0 {
                if !k.is_empty() {
                    k.push('&');
                }
                k.push_str(name);
                k.push('=');
                k.push_str(&self.parts[i]);
            }
        }
        if dims & GUEST_BIT != 0 {
            k.push_str("&guest=");
            k.push_str(&self.guest());
        }
        let k: Arc<str> = Arc::from(k);
        keys.insert(dims, k.clone());
        k
    }

    /// What tells this connection from others without a user (`GUEST_BIT`); empty with one.
    pub(super) fn guest(&self) -> String {
        if self.identity.is_empty() {
            self.id.to_string()
        } else {
            String::new()
        }
    }

    pub(super) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    /// Queues bytes for the client. `light` writes
    /// (pings) don't take on compression history on a connection that forgot it.
    pub(super) fn push(&self, bytes: &Bytes, light: bool) {
        let mut out = lock(&self.out);
        if out.closed {
            return;
        }
        #[cfg(feature = "compression")]
        let data = match &mut out.gzip {
            Some(g) if light => g.write_light(bytes),
            Some(g) => g.write(bytes),
            None => bytes.clone(),
        };
        #[cfg(not(feature = "compression"))]
        let data = {
            let _ = light;
            bytes.clone()
        };
        out.backlog += data.len();
        out.queue.push_back(data);
        out.last_write = Instant::now();
        if let Some(w) = out.waker.take() {
            w.wake();
        }
    }

    pub(super) fn compressing(&self) -> bool {
        #[cfg(feature = "compression")]
        return lock(&self.out).gzip.as_ref().is_some_and(|g| g.active());
        #[cfg(not(feature = "compression"))]
        false
    }
}

/// A connection's outgoing bytes, as an SSE response body. Dropping it (the client went away) closes the connection.
pub(crate) struct ConnBody {
    pub(super) hub: Arc<Hub>,
    pub(super) conn: Arc<Conn>,
    pub(super) done: bool,
}

impl futures::Stream for ConnBody {
    type Item = Bytes;
    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Bytes>> {
        let this = self.get_mut();
        if this.done {
            return Poll::Ready(None);
        }
        let mut out = lock(&this.conn.out);
        if let Some(b) = out.queue.pop_front() {
            out.backlog -= b.len();
            return Poll::Ready(Some(b));
        }
        if out.closed {
            #[cfg(feature = "compression")]
            if let Some(g) = out.gzip.take() {
                return Poll::Ready(Some(Bytes::from(g.end())));
            }
            this.done = true;
            return Poll::Ready(None);
        }
        match &out.waker {
            Some(w) if w.will_wake(cx.waker()) => {}
            _ => out.waker = Some(cx.waker().clone()),
        }
        Poll::Pending
    }
}

impl Drop for ConnBody {
    fn drop(&mut self) {
        self.hub.close(&self.conn);
    }
}
