//! One open SSE connection: its subscriptions, outgoing queue, and body.

use super::*;
use std::borrow::Cow;

/// Per-channel subscription state on a connection.
pub(super) struct Sub {
    /// Highest seq sent (or announced) for this channel on this connection.
    pub(super) baseline: u64,
    /// Batches that arrived before the channel's initial message was written; `None` once live.
    pub(super) queue: Option<VecDeque<PublishedBatch>>,
}

/// What the queues of a connection's subscriptions hold together.
#[derive(Default, Clone, Copy)]
pub(super) struct Queued {
    pub(super) batches: usize,
    pub(super) bytes: usize,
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

/// The variant dimensions in the order of their names (that of the keys in a JCS object, and of a `W` value).
pub(super) const DIMS: [Dimension; 5] = [
    Dimension::Catalog,
    Dimension::Locale,
    Dimension::Platform,
    Dimension::Timezone,
    Dimension::User,
];

/// The names of the dimensions in a bit set.
pub(super) fn dim_names(bits: u8) -> impl Iterator<Item = &'static str> {
    DIMS.into_iter()
        .filter(move |v| bits & dimension_bit(*v) != 0)
        .map(Dimension::name)
}

/// One open stream.
pub(crate) struct Conn {
    pub(crate) id: u64,
    /// The user's identity (`""`: anonymous), for the per-user connection count.
    pub(super) identity: String,
    /// The stream request's context: subscribers' batches are expanded with it.
    pub(crate) ctx: Ctx,
    /// The connection's [`variant`](Conn::variant) per dimension set (bit set).
    pub(super) variants: Mutex<HashMap<u8, Arc<str>>>,
    pub(super) subs: Mutex<Subs>,
    /// Changed only while `subs` is locked.
    pub(super) queued: Mutex<Queued>,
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

    /// This connection's variant of a batch varying on `dims` (Appendix A.5): the compact JCS object that maps
    /// each dimension to the connection's string for it (`""` when absent).
    pub(super) fn variant(&self, dims: u8) -> Arc<str> {
        let mut variants = lock(&self.variants);
        if let Some(v) = variants.get(&dims) {
            return v.clone();
        }
        let mut w = crate::json::Writer::with_capacity(64);
        w.byte(b'{');
        let mut first = true;
        for (name, value) in self.parts(dims) {
            w.member(&mut first, name);
            w.str(&value);
        }
        w.byte(b'}');
        let v: Arc<str> = Arc::from(w.into_string());
        variants.insert(dims, v.clone());
        v
    }

    /// The variant for a log line.
    pub(super) fn variant_label(&self, dims: u8) -> String {
        let parts = self.parts(dims);
        let parts: Vec<_> = parts.map(|(k, v)| format!("{k}={}", quoted(&v))).collect();
        parts.join("&")
    }

    /// The connection's string for each of `dims`, in the order of their names.
    fn parts(&self, dims: u8) -> impl Iterator<Item = (&'static str, Cow<'_, str>)> {
        let client = self.ctx.client_info();
        let of = |v: &'static Dimension| {
            let value = match v {
                Dimension::Catalog => {
                    format!("{}@{}", client.catalog_name, client.catalog_version).into()
                }
                Dimension::Locale => client.locale.as_deref().unwrap_or("").into(),
                Dimension::Platform => client.platform.as_deref().unwrap_or("").into(),
                Dimension::Timezone => client.timezone.as_deref().unwrap_or("").into(),
                Dimension::User => self.identity.as_str().into(),
            };
            (v.name(), value)
        };
        let guest = (dims & GUEST_BIT != 0).then(|| {
            // What tells this connection from others without a user; empty with one.
            let id = match self.identity.is_empty() {
                true => self.id.to_string(),
                false => String::new(),
            };
            ("guest", id.into())
        });
        let own = DIMS.iter().filter(move |v| dims & dimension_bit(**v) != 0);
        own.map(of).chain(guest)
    }

    /// Bytes that wait for the client. A single queued batch isn't counted: one large message alone isn't a slow client.
    pub(super) fn waiting(&self) -> usize {
        let queued = *lock(&self.queued);
        let behind = if queued.batches > 1 { queued.bytes } else { 0 };
        lock(&self.out).backlog + behind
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
