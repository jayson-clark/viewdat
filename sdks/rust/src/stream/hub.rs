//! The hub: connecting, channel attach and replay, fan-out, rendering, and lifecycle.

use super::*;

/// A channel with local subscribers.
pub(super) struct Chan {
    pub(super) name: Arc<str>,
    pub(super) subs: Mutex<HashMap<u64, Arc<Conn>>>,
    /// Resolves once the backend delivers the channel here.
    pub(super) ready: Shared<BoxFuture<'static, ()>>,
    pub(super) unlisten: Mutex<Option<Unlisten>>,
    pub(super) closed: AtomicBool,
    /// Completion of the previous batch's writes: batches are written in seq order.
    pub(super) last_write: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    /// The last initial message written (`ops: []` at the current seq) and its seq: the same
    /// buffer for every connection that subscribes at that seq, so its compressed segment is
    /// shared too (streaming §2.6).
    pub(super) initial: Mutex<Option<(u64, Option<u64>, Bytes)>>,
}

/// A parsed batch and the context dimensions its expansion depends on.
pub(super) struct Plan {
    pub(super) batch: PublishedBatch,
    pub(super) ops: Vec<Op>,
    /// Dimensions as a bit set (always including `catalog`).
    pub(super) dims: u8,
    pub(super) renders: AtomicU32,
    /// The section names referenced directly in the batch, sorted, and as a key.
    pub(super) sections: Vec<String>,
    pub(super) names_key: String,
}

/// A rendered variant: the SSE message, or (the render varied on more) the wider dimensions.
#[derive(Clone)]
pub(super) enum Lookup {
    Message(Bytes),
    Widen(u8),
}

pub(crate) struct Hub {
    pub(super) app: Weak<Inner>,
    pub(super) backend: Arc<dyn ChannelBackend>,
    pub(super) opts: StreamOptions,
    pub(super) conns: Mutex<Conns>,
    pub(super) channels: Mutex<HashMap<Arc<str>, Arc<Chan>>>,
    pub(super) inflight: Mutex<HashMap<String, Shared<BoxFuture<'static, Lookup>>>>,
    /// Dimensions learned per set of directly referenced section names (see `learn`).
    pub(super) learned: Mutex<HashMap<String, u8>>,
    pub(super) warned_widening: Mutex<HashSet<String>>,
    pub(super) pinging: AtomicBool,
    /// Set by `close_all`: new connections get `503 shutting_down`.
    pub(super) closing: AtomicBool,
    pub(super) next_conn: AtomicU64,
    pub(super) counters: Counters,
    /// Published batches rendering or waiting to be written (fan-out backpressure).
    pub(super) pending: AtomicUsize,
    pub(super) drained: tokio::sync::Notify,
    /// The SSE hello's bytes, the same buffer for every connection so its compressed segment is shared too (streaming §2.6).
    pub(super) hello: std::sync::OnceLock<Bytes>,
}

/// Open connections, and how many each user identity holds.
#[derive(Default)]
pub(super) struct Conns {
    pub(super) map: HashMap<u64, Arc<Conn>>,
    pub(super) per_user: HashMap<String, usize>,
}

tokio::task_local! {
    /// Set while a published batch is rendered for delivery: a `publish` from
    /// there (a section render publishing) is spawned and never waits for
    /// fan-out capacity, so it can't deadlock the delivery it runs in.
    static IN_DELIVERY: ();
}

/// Whether the caller runs inside a channel delivery's render.
pub(crate) fn in_delivery() -> bool {
    IN_DELIVERY.try_with(|_| ()).is_ok()
}

/// A random factor in [0.9, 1.0) for connection ages.
pub(super) fn age_factor() -> f64 {
    let mut b = [0u8; 4];
    let r = getrandom::fill(&mut b).map_or(0, |_| u32::from_le_bytes(b));
    0.9 + 0.1 * (r as f64 / (u32::MAX as f64 + 1.0))
}

impl Hub {
    pub(crate) fn new(
        app: Weak<Inner>,
        backend: Arc<dyn ChannelBackend>,
        opts: StreamOptions,
    ) -> Hub {
        Hub {
            app,
            backend,
            opts,
            conns: Mutex::default(),
            channels: Mutex::default(),
            inflight: Mutex::default(),
            learned: Mutex::default(),
            warned_widening: Mutex::default(),
            pinging: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            next_conn: AtomicU64::new(0),
            counters: Counters::default(),
            pending: AtomicUsize::new(0),
            drained: tokio::sync::Notify::new(),
            hello: std::sync::OnceLock::new(),
        }
    }

    pub(super) fn logger(&self) -> Option<Arc<Inner>> {
        self.app.upgrade()
    }

    pub(super) fn warn(&self, m: &str) {
        if let Some(a) = self.logger() {
            a.logger.warn(m);
        }
    }

    pub(super) fn error(&self, m: &str) {
        if let Some(a) = self.logger() {
            a.logger.error(m);
        }
    }

    pub(super) fn dev(&self) -> bool {
        self.app
            .upgrade()
            .is_some_and(|a| a.mode == Mode::Development)
    }

    pub(crate) fn metrics(&self) -> StreamMetrics {
        let c = &self.counters;
        let conns: Vec<Arc<Conn>> = lock(&self.conns).map.values().cloned().collect();
        StreamMetrics {
            connections: conns.len(),
            channels: lock(&self.channels).len(),
            connects: c.connects.load(Ordering::Relaxed),
            reconnects: c.reconnects.load(Ordering::Relaxed),
            replay_hits: c.replay_hits.load(Ordering::Relaxed),
            replay_misses: c.replay_misses.load(Ordering::Relaxed),
            deliveries: c.deliveries.load(Ordering::Relaxed),
            renders: c.renders.load(Ordering::Relaxed),
            renders_per_publish: *lock(&c.rpp),
            slow_closed: c.slow_closed.load(Ordering::Relaxed),
            age_closed: c.age_closed.load(Ordering::Relaxed),
            refused: c.refused.load(Ordering::Relaxed),
            pending_deliveries: self.pending.load(Ordering::Relaxed),
            histories: conns.iter().filter(|c| c.compressing()).count(),
        }
    }

    // ── Connecting ──────────────────────────────────────────────────────────

    /// Whether new connections are refused (`close_all` ran).
    pub(crate) fn is_closing(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    pub(super) fn refuse(&self, code: &str, status: u16, message: String) -> crate::Error {
        inc(&self.counters.refused);
        crate::Error::new(code)
            .with_status(status)
            .with_message(message)
    }

    /// Refuses a new connection while shutting down (`503 shutting_down`) or at
    /// `max_connections` (`503 overloaded`).
    fn check_capacity(&self, conns: &Conns) -> crate::Result<()> {
        if self.is_closing() {
            return Err(self
                .refuse("shutting_down", 503, "the server is shutting down".into())
                .with_header("Retry-After", "1"));
        }
        if conns.map.len() >= self.opts.max_connections {
            return Err(self
                .refuse(
                    "overloaded",
                    503,
                    "too many stream connections on this server".into(),
                )
                .with_header("Retry-After", "5"));
        }
        Ok(())
    }

    /// Registers a connection: refused as `check_capacity` says, or with `429 too_many_connections`
    /// at `max_connections_per_user` for a sealed-in user. Starts its age timer and the pinger.
    fn connect(self: &Arc<Self>, ctx: Ctx, gzip: bool) -> crate::Result<Arc<Conn>> {
        let identity = ctx.resolve_identity()?.to_owned();
        let c = ctx.client_info();
        let parts = [
            json_str(c.locale.as_deref().unwrap_or("")),
            json_str(c.timezone.as_deref().unwrap_or("")),
            json_str(c.platform.as_deref().unwrap_or("")),
            c.catalog_version.to_string(),
            json_str(&identity),
        ];
        let id = self.next_conn.fetch_add(1, Ordering::Relaxed);
        #[cfg_attr(not(feature = "compression"), allow(unused_mut))]
        let mut out = Out {
            queue: VecDeque::new(),
            backlog: 0,
            waker: None,
            closed: false,
            #[cfg(feature = "compression")]
            gzip: gzip.then(crate::compress::SseGzip::new),
            last_write: Instant::now(),
        };
        #[cfg(feature = "compression")]
        if gzip {
            out.backlog += crate::compress::GZIP_HEADER.len();
            out.queue
                .push_back(Bytes::from_static(&crate::compress::GZIP_HEADER));
        }
        #[cfg(not(feature = "compression"))]
        let _ = gzip;
        let conn = Arc::new(Conn {
            id,
            identity: identity.clone(),
            ctx,
            parts,
            keys: Mutex::default(),
            subs: Mutex::default(),
            out: Mutex::new(out),
            closed: AtomicBool::new(false),
            age_timer: Mutex::new(None),
        });
        {
            let mut conns = lock(&self.conns);
            self.check_capacity(&conns)?;
            if !identity.is_empty() {
                let n = conns.per_user.entry(identity.clone()).or_default();
                if *n >= self.opts.max_connections_per_user {
                    return Err(self.refuse(
                        "too_many_connections",
                        429,
                        format!(
                            "at most {} stream connections per user",
                            self.opts.max_connections_per_user
                        ),
                    ));
                }
                *n += 1;
            }
            conns.map.insert(id, conn.clone());
        }
        inc(&self.counters.connects);
        let age = self.opts.max_connection_age;
        if !age.is_zero() {
            let (hub, weak) = (Arc::downgrade(self), Arc::downgrade(&conn));
            let after = age.mul_f64(age_factor());
            let timer = tokio::spawn(async move {
                tokio::time::sleep(after).await;
                if let (Some(hub), Some(conn)) = (hub.upgrade(), weak.upgrade())
                    && !conn.is_closed()
                {
                    inc(&hub.counters.age_closed);
                    hub.close(&conn);
                }
            });
            conn.store_age_timer(timer.abort_handle());
        }
        self.start_pinger();
        Ok(conn)
    }

    /// Opens an SSE connection: writes `retry:` and the hello, then each requested
    /// channel's initial message in request order (streaming §2.2, §2.3).
    pub(crate) fn open(
        self: &Arc<Self>,
        ctx: Ctx,
        channels: Vec<String>,
        last_event_id: HashMap<String, u64>,
        gzip: bool,
    ) -> crate::Result<ConnBody> {
        let conn = self.connect(ctx, gzip)?;
        // The hello holds only the recovery window, and only when it isn't the default (streaming §2.2).
        let hello = self.hello.get_or_init(|| {
            Bytes::from(
                if self.opts.recovery_window == Duration::from_millis(3000) {
                    format!("retry: {}\ndata: {{}}\n\n", self.opts.retry.as_millis())
                } else {
                    format!(
                        "retry: {}\ndata: {{\"recoveryWindow\":{}}}\n\n",
                        self.opts.retry.as_millis(),
                        self.opts.recovery_window.as_millis()
                    )
                },
            )
        });
        conn.push(hello, false);
        if !last_event_id.is_empty() {
            inc(&self.counters.reconnects);
        }
        if !channels.is_empty() {
            let (hub, conn) = (self.clone(), conn.clone());
            tokio::spawn(async move {
                hub.initial(&conn, channels, last_event_id).await;
            });
        }
        Ok(self.body(conn))
    }

    fn body(self: &Arc<Self>, conn: Arc<Conn>) -> ConnBody {
        ConnBody {
            hub: self.clone(),
            conn,
            done: false,
        }
    }

    /// The SSE frame of `channel`'s initial message at `seq`, shared while the seq is current.
    fn initial_message(&self, channel: &str, seq: u64, age: Option<u64>) -> Bytes {
        let chan = lock(&self.channels).get(channel).cloned();
        let Some(chan) = chan else {
            return sse_frame(&baseline_message(channel, seq, age));
        };
        let mut initial = lock(&chan.initial);
        match &*initial {
            Some((s, a, msg)) if (*s, *a) == (seq, age) => msg.clone(),
            _ => {
                let msg = sse_frame(&baseline_message(channel, seq, age));
                *initial = Some((seq, age, msg.clone()));
                msg
            }
        }
    }

    pub(super) async fn initial(
        self: &Arc<Self>,
        conn: &Arc<Conn>,
        channels: Vec<String>,
        last: HashMap<String, u64>,
    ) {
        enum Init {
            Error(String, &'static str),
            Replay(Arc<str>, Vec<PublishedBatch>, u64),
            Baseline(Arc<str>, u64, Option<u64>),
        }
        let gate = tokio::sync::Semaphore::new(super::AUTHORIZE_CONCURRENCY);
        let gate = &gate;
        let inits = join_all(channels.into_iter().enumerate().map(|(i, ch)| {
            let after = last.get(&ch).copied();
            async move {
                // Counted before authorization: the first ones that fit are handled, the rest refused.
                if i >= self.opts.max_channels_per_connection {
                    return Init::Error(ch, "too_many_channels");
                }
                if !self.allowed(conn, &ch, gate).await {
                    return Init::Error(ch, "forbidden");
                }
                let Some((name, ready)) = self.attach(conn, &ch) else {
                    return Init::Error(ch, "forbidden");
                };
                ready.await;
                if let Some(after) = after {
                    match self.backend.replay(&ch, after, self.opts.max_replay).await {
                        Ok(Some(batches)) => {
                            inc(&self.counters.replay_hits);
                            let through = batches.last().map_or(after, |b| b.seq);
                            return Init::Replay(name, batches, through);
                        }
                        Ok(None) => inc(&self.counters.replay_misses),
                        Err(e) => {
                            inc(&self.counters.replay_misses);
                            self.error(&format!(
                                "channel \"{ch}\": the backend's replay failed: {e}"
                            ));
                        }
                    }
                }
                let seq = self.backend_seq(&ch).await;
                // Read after the seq: a batch published in between makes the channel look fresher, never older.
                let age = match after {
                    None => baseline_age(self.backend.age(&ch).await.unwrap_or_else(|e| {
                        self.error(&format!("channel \"{ch}\": the backend's age failed: {e}"));
                        Some(0)
                    })),
                    Some(_) => None,
                };
                Init::Baseline(name, seq, age)
            }
        }))
        .await;
        let mut live = Vec::new();
        let mut replayed = 0;
        for init in inits {
            if conn.is_closed() {
                return;
            }
            match init {
                Init::Error(ch, code) => {
                    let msg = format!(
                        "{{\"channel\":{},\"error\":{{\"code\":{}}}}}",
                        json_str(&ch),
                        json_str(code)
                    );
                    self.write(conn, &sse_frame(&msg), false);
                }
                Init::Replay(ch, batches, through) => {
                    let msgs = self
                        .replay_messages(conn, batches, &mut replayed)
                        .await
                        .unwrap_or_else(|| vec![sse_frame(&baseline_message(&ch, through, None))]);
                    if conn.is_closed() {
                        return;
                    }
                    for m in &msgs {
                        self.write(conn, m, false);
                    }
                    self.set_baseline(conn, &ch, through);
                    live.push(ch);
                }
                Init::Baseline(ch, seq, age) => {
                    let msg = self.initial_message(&ch, seq, age);
                    self.write(conn, &msg, false);
                    self.set_baseline(conn, &ch, seq);
                    live.push(ch);
                }
            }
        }
        // Live batches that arrived meanwhile, after every initial message.
        for ch in live {
            self.drain(conn, &ch).await;
        }
    }

    /// The messages of a replay, rendered a few at a time, so that one reconnect doesn't start a
    /// render for every batch it missed, and none once it has closed. `None` when the replay would
    /// pass the buffer limit, and be cut off again after every reconnect: the client gets a gap
    /// instead. `sent` counts bytes across the connection's channels.
    async fn replay_messages(
        self: &Arc<Self>,
        conn: &Arc<Conn>,
        batches: Vec<PublishedBatch>,
        sent: &mut usize,
    ) -> Option<Vec<Bytes>> {
        let limit = match batches.len() {
            0 | 1 => usize::MAX,
            _ => self.opts.max_buffered_bytes / 2,
        };
        let mut out = Vec::with_capacity(batches.len());
        let mut batches = batches.into_iter();
        while !conn.is_closed() && *sent <= limit {
            let part: Vec<_> = batches.by_ref().take(super::REPLAY_CONCURRENCY).collect();
            if part.is_empty() {
                break;
            }
            for m in join_all(part.into_iter().map(|b| self.message_for(conn, b))).await {
                *sent += m.len();
                out.push(m);
            }
        }
        (*sent <= limit).then_some(out)
    }

    pub(super) async fn backend_seq(&self, ch: &str) -> u64 {
        match self.backend.seq(ch).await {
            Ok(s) => s,
            Err(e) => {
                self.error(&format!("channel \"{ch}\": the backend's seq failed: {e}"));
                0
            }
        }
    }

    pub(super) fn set_baseline(&self, conn: &Conn, ch: &str, seq: u64) {
        if let Some(s) = lock(&conn.subs).get_mut(ch) {
            s.baseline = seq;
        }
    }

    /// Runs the channel's authorize function, at most `AUTHORIZE_CONCURRENCY`
    /// at a time per request (`gate`).
    pub(super) async fn allowed(
        &self,
        conn: &Conn,
        ch: &str,
        gate: &tokio::sync::Semaphore,
    ) -> bool {
        if !valid_channel(ch) || conn.is_closed() {
            return false;
        }
        let Some(app) = self.app.upgrade() else {
            return false;
        };
        let Some((route, params)) = app
            .channels
            .iter()
            .find_map(|r| r.matches(ch).map(|p| (r, p)))
        else {
            return false;
        };
        let Ok(_permit) = gate.acquire().await else {
            return false;
        };
        match std::panic::AssertUnwindSafe((route.authorize)(conn.ctx.clone(), params))
            .catch_unwind()
            .await
        {
            Ok(Ok(ok)) => ok,
            Ok(Err(e)) => {
                self.error(&format!(
                    "channel \"{ch}\": authorization failed ({e}); treated as forbidden"
                ));
                false
            }
            Err(_) => {
                self.error(&format!(
                    "channel \"{ch}\": authorization panicked; treated as forbidden"
                ));
                false
            }
        }
    }

    /// Subscribes `conn` to `ch` (initial messages pending) and returns when
    /// the channel's batches arrive here. `None` if the connection closed
    /// meanwhile: checked under `conn.subs`, which `close` also takes, so a
    /// close racing this can never leave the channel attached.
    pub(super) fn attach(
        self: &Arc<Self>,
        conn: &Arc<Conn>,
        ch: &str,
    ) -> Option<(Arc<str>, Shared<BoxFuture<'static, ()>>)> {
        let mut chans = lock(&self.channels);
        let chan = match chans.get(ch) {
            Some(c) => c.clone(),
            None => {
                let name: Arc<str> = Arc::from(ch);
                let chan = Arc::new_cyclic(|weak: &Weak<Chan>| {
                    let (hub, w) = (Arc::downgrade(self), weak.clone());
                    let (hub3, w3) = (hub.clone(), weak.clone());
                    let backend = self.backend.clone();
                    let n = name.clone();
                    let listen = tokio::spawn(async move {
                        let deliver = Arc::new(move |b: PublishedBatch| {
                            if let (Some(hub), Some(chan)) = (hub.upgrade(), w.upgrade()) {
                                hub.deliver(&chan, b);
                            }
                        });
                        // Retried while the channel has subscribers: a brief outage must not leave it mute.
                        let mut delay = Duration::from_millis(50);
                        loop {
                            let e = match backend.listen(&n, deliver.clone()).await {
                                Ok(un) => return Some(un),
                                Err(e) => e,
                            };
                            if let Some(h) = hub3.upgrade() {
                                h.error(&format!(
                                    "channel \"{n}\": the backend failed to listen; retrying: {e}"
                                ));
                            }
                            tokio::time::sleep(delay).await;
                            delay = (delay * 2).min(Duration::from_secs(5));
                            if w3
                                .upgrade()
                                .is_none_or(|c| c.closed.load(Ordering::Acquire))
                            {
                                return None;
                            }
                        }
                    });
                    let w2 = weak.clone();
                    let ready = async move {
                        let r = listen.await;
                        let chan = w2.upgrade();
                        if let Ok(Some(un)) = r {
                            match chan {
                                Some(c) if !c.closed.load(Ordering::Acquire) => {
                                    *lock(&c.unlisten) = Some(un);
                                    // Closed meanwhile: whoever closed it found no unlisten to call.
                                    if c.closed.load(Ordering::Acquire) {
                                        let un = lock(&c.unlisten).take();
                                        if let Some(un) = un {
                                            un();
                                        }
                                    }
                                }
                                _ => un(),
                            }
                        }
                    }
                    .boxed()
                    .shared();
                    Chan {
                        name: name.clone(),
                        subs: Mutex::default(),
                        ready,
                        unlisten: Mutex::new(None),
                        closed: AtomicBool::new(false),
                        last_write: Mutex::new(None),
                        initial: Mutex::new(None),
                    }
                });
                chans.insert(name, chan.clone());
                chan
            }
        };
        lock(&chan.subs).insert(conn.id, conn.clone());
        drop(chans);
        let mut subs = lock(&conn.subs);
        if conn.is_closed() {
            drop(subs);
            self.unlink(conn, &chan.name);
            return None;
        }
        subs.insert(
            chan.name.clone(),
            Sub {
                baseline: 0,
                queue: Some(Vec::new()),
            },
        );
        Some((chan.name.clone(), chan.ready.clone()))
    }

    pub(super) fn detach(&self, conn: &Conn, ch: &str) {
        if lock(&conn.subs).remove(ch).is_none() {
            return;
        }
        self.unlink(conn, ch);
    }

    /// Removes `conn` from the channel's subscribers; the last one out stops listening.
    pub(super) fn unlink(&self, conn: &Conn, ch: &str) {
        let mut chans = lock(&self.channels);
        let Some(chan) = chans.get(ch).cloned() else {
            return;
        };
        let mut subs = lock(&chan.subs);
        subs.remove(&conn.id);
        if subs.is_empty() {
            chan.closed.store(true, Ordering::Release);
            chans.remove(ch);
            drop(subs);
            drop(chans);
            let un = lock(&chan.unlisten).take();
            if let Some(un) = un {
                un();
            }
        }
    }

    /// Writes the batches queued while the channel's initial message was pending, then goes live.
    pub(super) async fn drain(self: &Arc<Self>, conn: &Arc<Conn>, ch: &str) {
        loop {
            let next = {
                let mut subs = lock(&conn.subs);
                let Some(sub) = subs.get_mut(ch) else {
                    return;
                };
                let baseline = sub.baseline;
                let Some(q) = &mut sub.queue else {
                    return;
                };
                q.retain(|b| b.seq > baseline);
                if q.is_empty() {
                    sub.queue = None;
                    return;
                }
                q.remove(0)
            };
            let seq = next.seq;
            let msg = self.message_for(conn, next).await;
            if conn.is_closed() {
                return;
            }
            let ok = {
                let mut subs = lock(&conn.subs);
                match subs.get_mut(ch) {
                    Some(s) if seq > s.baseline => {
                        s.baseline = seq;
                        true
                    }
                    Some(_) => false,
                    None => return,
                }
            };
            if ok {
                self.write(conn, &msg, false);
            }
        }
    }

    // ── Fan-out ─────────────────────────────────────────────────────────────

    pub(super) fn deliver(self: &Arc<Self>, chan: &Arc<Chan>, batch: PublishedBatch) {
        if chan.closed.load(Ordering::Acquire) {
            return;
        }
        let started = Instant::now();
        let mut plan: Option<Arc<Plan>> = None;
        let mut groups: HashMap<Arc<str>, Vec<Arc<Conn>>> = HashMap::new();
        {
            let subs = lock(&chan.subs);
            for conn in subs.values() {
                let mut cs = lock(&conn.subs);
                let Some(sub) = cs.get_mut(&*batch.channel) else {
                    continue;
                };
                if let Some(q) = &mut sub.queue {
                    q.push(batch.clone());
                    continue;
                }
                drop(cs);
                let p = plan.get_or_insert_with(|| self.plan(batch.clone()));
                groups
                    .entry(conn.variant_key(p.dims))
                    .or_default()
                    .push(conn.clone());
            }
        }
        let Some(plan) = plan else {
            return;
        };
        // Every variant renders now (splitting groups whose output turns out to vary more).
        let hub = self.clone();
        let p = plan.clone();
        let work = async move {
            let mut dims = p.dims;
            // What other instances learned about these sections (Appendix A.6): regroup if it adds dimensions.
            if !p.sections.is_empty() {
                let shared = hub
                    .backend
                    .widenings(&p.names_key)
                    .await
                    .unwrap_or_default();
                let extra = dims_of(shared.iter().map(String::as_str));
                if extra & !dims != 0 {
                    dims |= extra;
                    *lock(&hub.learned).entry(p.names_key.clone()).or_default() |= extra;
                    let members: Vec<Arc<Conn>> = groups.into_values().flatten().collect();
                    groups = HashMap::new();
                    for m in members {
                        groups.entry(m.variant_key(dims)).or_default().push(m);
                    }
                }
            }
            join_all(
                groups
                    .into_values()
                    .map(|g| hub.clone().assign(p.clone(), g, dims)),
            )
            .await
            .into_iter()
            .flatten()
            .collect::<Vec<(Bytes, Vec<Arc<Conn>>)>>()
        }
        .boxed();
        // Writes of successive batches happen in seq order. When nothing is in flight on the
        // channel and the renders complete at once (inline nodes, cached or synchronous
        // sections), write now: no task, and batches go out in publish order.
        let mut last = lock(&chan.last_write);
        if last
            .as_mut()
            .is_some_and(|rx| rx.try_recv().is_ok() || rx.is_terminated())
        {
            *last = None;
        }
        // Renders run with IN_DELIVERY set: a section that publishes from here is spawned (no re-entrant deadlock).
        let mut work = Box::pin(IN_DELIVERY.scope((), work));
        if last.is_none() {
            let waker = futures::task::noop_waker();
            if let Poll::Ready(parts) = work.as_mut().poll(&mut Context::from_waker(&waker)) {
                drop(last);
                self.write_parts(&plan, parts, started);
                return;
            }
        }
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let prev = last.replace(done_rx);
        drop(last);
        self.pending.fetch_add(1, Ordering::AcqRel);
        let hub = self.clone();
        tokio::spawn(async move {
            struct Done(Arc<Hub>);
            impl Drop for Done {
                fn drop(&mut self) {
                    self.0.pending.fetch_sub(1, Ordering::AcqRel);
                    self.0.drained.notify_waiters();
                }
            }
            let _done = Done(hub.clone());
            let parts = work.await;
            if let Some(prev) = prev {
                let _ = prev.await;
            }
            hub.write_parts(&plan, parts, started);
            let _ = done_tx.send(());
        });
    }

    /// Fan-out backpressure: waits while more than `max_pending_deliveries`
    /// published batches are rendering or waiting to be written here.
    pub(crate) async fn capacity(&self) {
        loop {
            let notified = self.drained.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.pending.load(Ordering::Acquire) <= self.opts.max_pending_deliveries {
                return;
            }
            notified.await;
        }
    }

    pub(super) fn write_parts(
        self: &Arc<Self>,
        plan: &Plan,
        parts: Vec<(Bytes, Vec<Arc<Conn>>)>,
        started: Instant,
    ) {
        let (channel, seq) = (&plan.batch.channel, plan.batch.seq);
        let mut written = 0;
        for (bytes, members) in &parts {
            for conn in members {
                if conn.is_closed() {
                    continue;
                }
                {
                    let mut cs = lock(&conn.subs);
                    match cs.get_mut(&**channel) {
                        Some(s) if seq > s.baseline => s.baseline = seq,
                        _ => continue,
                    }
                }
                self.write(conn, bytes, false);
                written += 1;
            }
        }
        self.delivered(plan, parts.len(), written, started.elapsed());
    }

    /// The message for each subset of `members` that may share one. The group
    /// was keyed by `dims`; if its render expanded sections varying on more,
    /// the result isn't shared: the group is split by the wider key and each
    /// part gets its own render (the rendering connection's part reuses it).
    pub(super) fn assign(
        self: Arc<Self>,
        plan: Arc<Plan>,
        members: Vec<Arc<Conn>>,
        dims: u8,
    ) -> BoxFuture<'static, Vec<(Bytes, Vec<Arc<Conn>>)>> {
        async move {
            let (bytes, wide) = self.resolve(&plan, &members[0], dims).await;
            if wide == dims {
                return vec![(bytes, members)];
            }
            let mut split: HashMap<Arc<str>, Vec<Arc<Conn>>> = HashMap::new();
            for m in members {
                split.entry(m.variant_key(wide)).or_default().push(m);
            }
            join_all(
                split
                    .into_values()
                    .map(|g| self.clone().assign(plan.clone(), g, wide)),
            )
            .await
            .into_iter()
            .flatten()
            .collect()
        }
        .boxed()
    }

    pub(super) fn delivered(
        &self,
        plan: &Plan,
        variants: usize,
        written: usize,
        elapsed: Duration,
    ) {
        inc(&self.counters.deliveries);
        let renders = plan.renders.load(Ordering::Relaxed);
        {
            let mut r = lock(&self.counters.rpp);
            r.count += 1;
            r.sum += renders as u64;
            r.max = r.max.max(renders as u64);
        }
        let (channel, seq) = (&plan.batch.channel, plan.batch.seq);
        if self.dev() && renders > super::RENDER_WARNING {
            self.warn(&format!(
                "channel \"{channel}\" seq {seq} rendered {renders} variants (more than {}): declare `varies` on its sections precisely (sections §2.1)",
                super::RENDER_WARNING
            ));
        }
        if let Some(f) = &self.opts.on_delivered {
            f(&DeliveryInfo {
                channel: channel.to_string(),
                seq,
                renders,
                variants,
                subscribers: written,
                elapsed,
            });
        }
    }

    pub(super) fn plan(&self, batch: PublishedBatch) -> Arc<Plan> {
        let ops = match parse_ops(&batch.ops) {
            Ok(ops) => ops,
            Err(e) => {
                // The seq is still sent, so clients' ordering stays intact (streaming §2.2.2).
                self.error(&format!(
                    "channel \"{}\" seq {}: the batch isn't a JSON array of ops ({e}); sending it empty",
                    batch.channel, batch.seq
                ));
                Vec::new()
            }
        };
        let app = self.app.upgrade();
        let mut dims = dimension_bit(Dimension::Catalog);
        let mut names = std::collections::BTreeSet::new();
        fn visit(n: &Node, names: &mut std::collections::BTreeSet<String>) {
            match n {
                Node::Section(r) => {
                    names.insert(r.section.clone());
                }
                Node::Element(e) => {
                    for c in &e.children {
                        visit(c, names);
                    }
                    for (_, l) in &e.slots {
                        for c in l {
                            visit(c, names);
                        }
                    }
                    if let Some(fb) = &e.fallback {
                        visit(fb, names);
                    }
                }
                Node::Defer(_) => {}
            }
        }
        for o in &ops {
            match o {
                Op::Replace { node, .. }
                | Op::Root {
                    node: Some(node), ..
                } => visit(node, &mut names),
                Op::Insert { nodes, .. } => nodes.iter().for_each(|n| visit(n, &mut names)),
                _ => {}
            }
        }
        for name in &names {
            // An unregistered section counts as varying on everything, like any failing one.
            dims |= app
                .as_ref()
                .and_then(|a| a.sections.get(name))
                .map_or(ALL_BITS, |d| varies_bits(d.varies.as_deref()));
        }
        let sections: Vec<String> = names.into_iter().collect();
        // The compact JSON array of the sorted names: the key of the learned widenings, shared across instances (Appendix A.6).
        let names_key = serde_json::to_string(&sections).expect("strings serialize");
        // What earlier publishes of these sections were found to vary on, beyond their declarations.
        dims |= lock(&self.learned).get(&names_key).copied().unwrap_or(0);
        Arc::new(Plan {
            batch,
            ops,
            dims,
            renders: AtomicU32::new(0),
            sections,
            names_key,
        })
    }

    /// The SSE bytes of a batch for one connection's variant (replay and queued batches).
    pub(super) async fn message_for(
        self: &Arc<Self>,
        conn: &Arc<Conn>,
        batch: PublishedBatch,
    ) -> Bytes {
        let plan = self.plan(batch);
        self.resolve(&plan, conn, plan.dims).await.0
    }

    /// The message for `conn`'s variant, keyed by `dims` (widened as needed
    /// until the render varies on nothing more). Each `(channel, seq,
    /// variant)` renders once: shared through the backend's cache, concurrent
    /// requests collapsed.
    pub(super) async fn resolve(
        self: &Arc<Self>,
        plan: &Arc<Plan>,
        conn: &Arc<Conn>,
        mut dims: u8,
    ) -> (Bytes, u8) {
        loop {
            match self.lookup(plan, conn, dims).await {
                Lookup::Message(b) => return (b, dims),
                Lookup::Widen(w) if w | dims != dims => dims |= w,
                // A cache that answers with a narrower pointer can't be followed: render without it.
                Lookup::Widen(_) => {
                    return (
                        sse_frame(&baseline_message(&plan.batch.channel, plan.batch.seq, None)),
                        dims,
                    );
                }
            }
        }
    }

    pub(super) fn lookup(
        self: &Arc<Self>,
        plan: &Arc<Plan>,
        conn: &Arc<Conn>,
        dims: u8,
    ) -> Shared<BoxFuture<'static, Lookup>> {
        let key = cache_key(plan, conn, dims);
        let mut inflight = lock(&self.inflight);
        if let Some(f) = inflight.get(&key) {
            return f.clone();
        }
        let (hub, plan2, conn2, key2) = (self.clone(), plan.clone(), conn.clone(), key.clone());
        let fut = async move {
            let compute = hub.clone().render(plan2.clone(), conn2, dims).boxed();
            // A variant with the user in it is per user: no cache retains it (the inflight map collapses concurrent renders).
            let shared = dims & dimension_bit(Dimension::User) == 0;
            let cached = if shared {
                hub.backend.expansion(key2.clone(), compute).await
            } else {
                Ok(Arc::from(compute.await))
            };
            let v = match cached {
                Ok(v) => v,
                Err(e) => {
                    hub.error(&format!(
                        "channel \"{}\" seq {}: the expansion cache failed: {e}",
                        plan2.batch.channel, plan2.batch.seq
                    ));
                    Arc::from(format!(
                        "M{}",
                        baseline_message(&plan2.batch.channel, plan2.batch.seq, None)
                    ))
                }
            };
            lock(&hub.inflight).remove(&key2);
            match v.strip_prefix('W') {
                Some(w) => Lookup::Widen(dims_of(w.split(','))),
                None => Lookup::Message(sse_frame(v.strip_prefix('M').unwrap_or(&v))),
            }
        }
        .boxed()
        .shared();
        inflight.insert(key, fut.clone());
        fut
    }

    /// Renders one variant. Cached values are `M<message JSON>`, or `W<dims>`
    /// when the render expanded sections varying on more than `dims`: then
    /// the message is stored under the wider key instead, and readers of this
    /// key follow it.
    pub(super) async fn render(
        self: Arc<Self>,
        plan: Arc<Plan>,
        conn: Arc<Conn>,
        dims: u8,
    ) -> String {
        let (channel, seq) = (&plan.batch.channel, plan.batch.seq);
        plan.renders.fetch_add(1, Ordering::Relaxed);
        inc(&self.counters.renders);
        let Some(app) = self.app.upgrade() else {
            return format!("M{}", baseline_message(channel, seq, None));
        };
        let label: Arc<str> = Arc::from(format!(
            "channel \"{channel}\" seq {seq} variant {{{}}}",
            conn.variant_key(dims)
        ));
        // Every section this render expands (nested ones and ctx.section() calls included) reports its `varies`.
        let track = Arc::new(AtomicU8::new(0));
        let ctx = conn.ctx.with_env(Some(Arc::new(Env {
            lenient: true,
            track: Some(track.clone()),
            collect: None,
            label: Some(label.clone()),
            no_sealing: true,
            ids: Default::default(),
        })));
        // This render's remote sections add their state and channels after its ops (sections §8.1).
        let ctx = ctx.with_fresh_sink();
        let ops = match std::panic::AssertUnwindSafe(expand_ops(plan.ops.clone(), &ctx))
            .catch_unwind()
            .await
        {
            Ok(Ok(mut ops)) => {
                ctx.push_remote_ops(&mut ops);
                // What the platform answers vary on is this render's too; a no-store one makes it per
                // subscriber (sections §8.1).
                track.fetch_or(ctx.remote_varies(), Ordering::Relaxed);
                ops
            }
            Ok(Err(e)) => {
                app.logger.error(&format!(
                    "{label}: expansion failed ({e}); sending an empty batch"
                ));
                Vec::new()
            }
            Err(_) => {
                app.logger.error(&format!(
                    "{label}: expansion panicked; sending an empty batch"
                ));
                Vec::new()
            }
        };
        // Production rules for every subscriber: failures are removed, too-new output stripped (streaming §2.2.2).
        let logger = Prefixed {
            label: &label,
            inner: &*app.logger,
        };
        let a = crate::AppHandle { inner: app.clone() };
        let encoded = a
            .encoder(conn.ctx.client_info(), false)
            .mode(Mode::Production)
            .validate(a.should_validate(false))
            .logger(&logger)
            .ops(&ops)
            .unwrap_or_else(|e| {
                app.logger.error(&format!(
                    "{label}: encoding failed ({e}); sending an empty batch"
                ));
                "[]".to_owned()
            });
        let msg = format!(
            "M{{\"channel\":{},\"seq\":{seq},\"ops\":{encoded}}}",
            json_str(channel)
        );
        let varies = track.load(Ordering::Relaxed);
        let wide = dims | varies;
        if wide == dims {
            return msg;
        }
        self.learn(&plan, wide, varies);
        if varies & GUEST_BIT != 0 && dims & dimension_bit(Dimension::User) == 0 {
            // A key without the user is shared, and `guest` isn't: it points at the user's key, whose render finds the
            // guest's.
            return widen_value(wide & !GUEST_BIT);
        }
        let key = cache_key(&plan, &conn, wide);
        if wide & dimension_bit(Dimension::User) == 0 {
            if let Err(e) = self
                .backend
                .expansion(key, futures::future::ready(msg).boxed())
                .await
            {
                self.error(&format!("{label}: the expansion cache failed: {e}"));
            }
        } else {
            // A personal render is kept in no cache: only the in-process single-flight map holds
            // it, briefly, for the rendering connection that follows the pointer.
            let ready = futures::future::ready(Lookup::Message(sse_frame(
                msg.strip_prefix('M').unwrap_or(&msg),
            )))
            .boxed()
            .shared();
            lock(&self.inflight).insert(key.clone(), ready);
            let hub = Arc::downgrade(&self);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                if let Some(h) = hub.upgrade() {
                    lock(&h.inflight).remove(&key);
                }
            });
        }
        widen_value(wide)
    }

    /// Remembers that these sections vary on `wide`, so later publishes are keyed right up front.
    pub(super) fn learn(&self, plan: &Plan, wide: u8, varies: u8) {
        *lock(&self.learned)
            .entry(plan.names_key.clone())
            .or_default() |= wide;
        // Tell the other instances too (Appendix A.6); best effort.
        let (backend, key) = (self.backend.clone(), plan.names_key.clone());
        let names: Vec<&'static str> = ALPHA
            .iter()
            .filter(|(v, _)| wide & dimension_bit(*v) != 0)
            .map(|(_, n)| *n)
            .collect();
        tokio::spawn(async move {
            let _ = backend.widen(&key, &names).await;
        });
        let Some(app) = self.app.upgrade() else {
            return;
        };
        if app.mode != Mode::Development {
            return;
        }
        for name in &plan.sections {
            let declared = app
                .sections
                .get(name)
                .map_or(ALL_BITS, |d| varies_bits(d.varies.as_deref()));
            let extra = varies & !declared & ALL_BITS;
            if extra == 0 || !lock(&self.warned_widening).insert(name.clone()) {
                continue;
            }
            let list = |bits: u8| {
                DIMS.iter()
                    .filter(|(v, _)| bits & dimension_bit(*v) != 0)
                    .map(|(_, n)| format!("\"{n}\""))
                    .collect::<Vec<_>>()
                    .join(",")
            };
            app.logger.warn(&format!(
                "section \"{name}\" declares varies [{}], but its output on channel \"{}\" also varies on [{}] (nested sections): each variant is now rendered separately; declare the full `varies` (sections §2)",
                list(declared),
                plan.batch.channel,
                list(extra)
            ));
        }
    }

    // ── Writing and lifecycle ───────────────────────────────────────────────

    /// Queues bytes for a connection; a client with too much unread is dropped.
    pub(super) fn write(self: &Arc<Self>, conn: &Arc<Conn>, bytes: &Bytes, light: bool) {
        // Checked before writing: one large message alone isn't a slow client.
        let backlog = lock(&conn.out).backlog;
        if backlog <= self.opts.max_buffered_bytes {
            conn.push(bytes, light);
        } else {
            inc(&self.counters.slow_closed);
            self.warn(&format!(
                "stream {}: the client stopped reading ({backlog} bytes unread); dropping them and closing",
                conn.id
            ));
            // The queued bytes are dropped and the body ends at once. What the socket already holds stays the HTTP
            // server's (or a proxy's) to give up on: hyper has no write timeout.
            lock(&conn.out).drop_queued();
            self.close(conn);
        }
    }

    /// Closes a connection and releases its subscriptions.
    pub(crate) fn close(&self, conn: &Conn) {
        if conn.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let chans: Vec<Arc<str>> = lock(&conn.subs).keys().cloned().collect();
        for ch in chans {
            self.detach(conn, &ch);
        }
        if let Some(t) = lock(&conn.age_timer).take() {
            t.abort();
        }
        {
            let mut out = lock(&conn.out);
            out.closed = true;
            if let Some(w) = out.waker.take() {
                w.wake();
            }
        }
        let mut conns = lock(&self.conns);
        if conns.map.remove(&conn.id).is_some()
            && !conn.identity.is_empty()
            && let Some(n) = conns.per_user.get_mut(&conn.identity)
        {
            *n -= 1;
            if *n == 0 {
                conns.per_user.remove(&conn.identity);
            }
        }
    }

    /// Graceful shutdown: refuses new connections (`503 shutting_down`) from
    /// now on and closes every open one; clients reconnect elsewhere and replay.
    pub(crate) fn close_all(&self) {
        self.closing.store(true, Ordering::Release);
        let all: Vec<Arc<Conn>> = lock(&self.conns).map.values().cloned().collect();
        for c in all {
            self.close(&c);
        }
    }

    /// One timer for all connections. A connection idle for most of an
    /// interval is pinged, and its compression history (if any) is forgotten
    /// first, so idle connections hold none.
    pub(super) fn start_pinger(self: &Arc<Self>) {
        let every = self.opts.ping_interval;
        if every.is_zero() || self.pinging.swap(true, Ordering::AcqRel) {
            return;
        }
        let hub = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval_at(Instant::now() + every, every);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                let Some(hub) = hub.upgrade() else {
                    return;
                };
                let conns: Vec<Arc<Conn>> = lock(&hub.conns).map.values().cloned().collect();
                if conns.is_empty() {
                    hub.pinging.store(false, Ordering::Release);
                    // A connection may have opened between the check and the flag.
                    if lock(&hub.conns).map.is_empty() || hub.pinging.swap(true, Ordering::AcqRel) {
                        return;
                    }
                    continue;
                }
                let now = Instant::now();
                let due = now.checked_sub(every.mul_f64(0.75)).unwrap_or(now);
                let ping = Bytes::from_static(PING);
                for c in conns {
                    if lock(&c.out).last_write > due {
                        continue;
                    }
                    #[cfg(feature = "compression")]
                    if let Some(g) = &mut lock(&c.out).gzip {
                        g.release();
                    }
                    hub.write(&c, &ping, true);
                }
            }
        });
    }
}

/// The dimensions by name, in alphabetical order (the order of keys in a JCS object, and of a `W` value).
pub(super) const ALPHA: [(Dimension, &str); 5] = [
    (Dimension::Catalog, "catalog"),
    (Dimension::Locale, "locale"),
    (Dimension::Platform, "platform"),
    (Dimension::Timezone, "timezone"),
    (Dimension::User, "user"),
];

/// The key of a rendered variant (Appendix A.5): the compact JCS text of `[channel, seq, variant]`, where
/// `variant` maps each dimension of `dims` to the connection's string for it (`""` when absent).
pub(super) fn cache_key(plan: &Plan, conn: &Conn, dims: u8) -> String {
    let c = conn.ctx.client_info();
    let mut k = format!("[{},{},{{", json_str(&plan.batch.channel), plan.batch.seq);
    let mut first = true;
    for (v, name) in ALPHA {
        if dims & dimension_bit(v) == 0 {
            continue;
        }
        if !std::mem::take(&mut first) {
            k.push(',');
        }
        let value = match v {
            Dimension::Catalog => format!("{}@{}", c.catalog_name, c.catalog_version),
            Dimension::Locale => c.locale.clone().unwrap_or_default(),
            Dimension::Platform => c.platform.clone().unwrap_or_default(),
            Dimension::Timezone => c.timezone.clone().unwrap_or_default(),
            _ => conn.identity.clone(),
        };
        k.push_str(&format!("\"{name}\":{}", json_str(&value)));
    }
    if dims & GUEST_BIT != 0 {
        k.push_str(&format!(",\"guest\":\"{}\"", conn.guest()));
    }
    k.push_str("}]");
    k
}

/// `W` and the dimensions, comma-separated in alphabetical order: the cached value that points at a wider key.
pub(super) fn widen_value(bits: u8) -> String {
    let names: Vec<&str> = ALPHA
        .iter()
        .filter(|(v, _)| bits & dimension_bit(*v) != 0)
        .map(|(_, n)| *n)
        .chain((bits & GUEST_BIT != 0).then_some("guest"))
        .collect();
    format!("W{}", names.join(","))
}

/// The dimensions named in a `W` value or a list of widenings.
pub(super) fn dims_of<'a>(names: impl IntoIterator<Item = &'a str>) -> u8 {
    names
        .into_iter()
        .map(|n| match ALPHA.iter().find(|(_, a)| *a == n) {
            Some((v, _)) => dimension_bit(*v),
            None if n == "guest" => GUEST_BIT,
            None => 0,
        })
        .fold(0, |b, bit| b | bit)
}

pub(super) fn parse_ops(json: &str) -> Result<Vec<Op>, String> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let serde_json::Value::Array(list) = v else {
        return Err("not an array".into());
    };
    list.iter()
        .map(|o| Op::from_json(o).map_err(|e| e.to_string()))
        .collect()
}

/// A logger that prefixes every message (channel, seq, variant).
pub(super) struct Prefixed<'a> {
    pub(super) label: &'a str,
    pub(super) inner: &'a dyn Logger,
}

impl Logger for Prefixed<'_> {
    fn warn(&self, m: &str) {
        self.inner.warn(&format!("{}: {m}", self.label));
    }
    fn error(&self, m: &str) {
        self.inner.error(&format!("{}: {m}", self.label));
    }
}
