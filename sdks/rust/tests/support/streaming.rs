//! Runners for the `progressive` and `stream` conformance fixtures
//! (spec/conformance/README.md). They return what the SDK produced, in the
//! shape of the fixture's `expect`, so the test can compare and report.

use super::{Lines, shop_catalog};
use bytes::Bytes;
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use viewdat::{
    App, AppHandle, ChannelParams, Ctx, Dimension, Document, Element, Error, MemoryBackend, Mode,
    Node, SectionDef, StreamOptions, defer,
};

/// The defer timeout the runner configures; `timeout` parts never finish.
pub const RUNNER_DEFER_TIMEOUT: Duration = Duration::from_millis(150);

fn mode(fx: &Value) -> Mode {
    if fx["mode"] == "development" {
        Mode::Development
    } else {
        Mode::Production
    }
}

/// Replaces `{user}` and `{locale}` in strings with the render context's.
fn substitute(v: &Value, user: &str, locale: &str) -> Value {
    match v {
        Value::String(s) => Value::String(s.replace("{user}", user).replace("{locale}", locale)),
        Value::Array(a) => Value::Array(a.iter().map(|x| substitute(x, user, locale)).collect()),
        Value::Object(m) => Value::Object(
            m.iter()
                .map(|(k, x)| (k.clone(), substitute(x, user, locale)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn variant(name: &str) -> Dimension {
    match name {
        "locale" => Dimension::Locale,
        "timezone" => Dimension::Timezone,
        "platform" => Dimension::Platform,
        "catalog" => Dimension::Catalog,
        "user" => Dimension::User,
        other => panic!("unknown variant {other}"),
    }
}

fn stub_sections(mut app: App, sections: &Value, gates: &Gates) -> App {
    let Some(sections) = sections.as_object() else {
        return app;
    };
    for (name, s) in sections {
        let (output, error) = (s.get("output").cloned(), s.get("error").cloned());
        let gates = gates.clone();
        let mut def = SectionDef::new(move |ctx: Ctx| {
            let (output, error, gates) = (output.clone(), error.clone(), gates.clone());
            async move {
                if let Some(e) = error {
                    return Err(Error::new("stub").with_message(format!("stub {e}")));
                }
                let user = ctx.identity().unwrap().to_owned();
                let locale = ctx.client().locale().unwrap_or_default().to_owned();
                Ok(gates.convert(&substitute(&output.unwrap(), &user, &locale)))
            }
        });
        if let Some(v) = s.get("varies").and_then(Value::as_array) {
            def = def.varies(v.iter().map(|x| variant(x.as_str().unwrap())));
        }
        app = app.section(name, def);
    }
    app
}

// ── progressive ─────────────────────────────────────────────────────────────

/// A part's release and done signals.
type Gate = (watch::Sender<bool>, watch::Sender<bool>);

/// Gates per `order`: a part's render waits for `release`, then signals `done`.
#[derive(Clone)]
pub struct Gates {
    open: bool,
    slots: Arc<Mutex<HashMap<u64, Gate>>>,
    orders: Arc<Mutex<Vec<u64>>>,
}

impl Gates {
    fn new(open: bool) -> Gates {
        Gates {
            open,
            slots: Arc::default(),
            orders: Arc::default(),
        }
    }

    fn slot(&self, k: u64) -> Gate {
        self.slots
            .lock()
            .unwrap()
            .entry(k)
            .or_insert_with(|| (watch::channel(false).0, watch::channel(false).0))
            .clone()
    }

    async fn wait(&self, k: u64) {
        if !self.open {
            let _ = self.slot(k).0.subscribe().wait_for(|v| *v).await;
        }
    }
    fn release(&self, k: u64) {
        self.slot(k).0.send_replace(true);
    }
    fn done(&self, k: u64) {
        self.slot(k).1.send_replace(true);
    }
    async fn settled(&self, k: u64) {
        let _ = self.slot(k).1.subscribe().wait_for(|v| *v).await;
    }

    /// Turns the fixture's JSON (with defer markers) into SDK source values.
    pub fn convert(&self, v: &Value) -> Node {
        let m = v.as_object().expect("a node");
        if m.contains_key("defer") && !m.contains_key("type") {
            let id = m["defer"].as_str().unwrap().to_owned();
            let r = m["render"].clone();
            let timeout = r.get("timeout").is_some();
            // A timeout part never finishes: it fails when the defer timeout passes, after the ordered parts.
            let order = if timeout {
                None
            } else {
                m.get("order").and_then(Value::as_u64)
            };
            if let Some(o) = order {
                self.orders.lock().unwrap().push(o);
            }
            let gates = self.clone();
            let did = id.clone();
            // Like `finally`: a cancelled (dropped) render settles too. The guard lives outside the
            // future so it fires even when the SDK aborts the part before its first poll.
            struct Done(Gates, Option<u64>);
            impl Drop for Done {
                fn drop(&mut self) {
                    if let Some(o) = self.1 {
                        self.0.done(o);
                    }
                }
            }
            let done = Done(gates.clone(), order);
            let mut d = defer(id, self.convert(&m["placeholder"]), async move {
                let _done = done;
                if timeout {
                    std::future::pending::<()>().await;
                }
                if let Some(o) = order {
                    gates.wait(o).await;
                }
                if r.get("error").is_some() {
                    Err(Error::new("stub").with_message(format!("stub defer {did} failed")))
                } else {
                    Ok(gates.convert(&r["node"]))
                }
            });
            if let Some(fb) = m.get("fallback") {
                d = d.with_fallback(self.convert(fb));
            }
            return d.into();
        }
        if m.contains_key("section") {
            return Node::from_json(v).unwrap();
        }
        let mut bare = m.clone();
        let children = bare.remove("children");
        let slots = bare.remove("slots");
        let fallback = bare.remove("fallback");
        let mut e = Element::from_json(&Value::Object(bare)).unwrap();
        if let Some(Value::Array(c)) = children {
            e = e.with_children(c.iter().map(|x| self.convert(x)));
        }
        if let Some(Value::Object(s)) = slots {
            for (name, list) in s {
                e = e.with_slot_nodes(
                    name,
                    list.as_array().unwrap().iter().map(|x| self.convert(x)),
                );
            }
        }
        if let Some(fb) = fallback {
            e = e.with_fallback(self.convert(&fb));
        }
        Node::Element(e)
    }
}

fn progressive_app(fx: &Value, open: bool) -> (AppHandle, Gates, String) {
    let gates = Gates::new(open);
    let app = App::new(shop_catalog())
        .mode(mode(fx))
        .logger(Lines::default())
        .defer_timeout(RUNNER_DEFER_TIMEOUT);
    let app = stub_sections(app, &fx["sections"], &gates);
    let source = fx["source"].clone();
    let path = source["path"].as_str().unwrap_or("/").to_owned();
    let view_path = path.split('?').next().unwrap().to_owned();
    let g = gates.clone();
    let app = app.view(&view_path, move |_ctx: Ctx| {
        let (source, g) = (source.clone(), g.clone());
        async move {
            let mut doc = Document::new(g.convert(&source["root"]));
            if let Some(p) = source["path"].as_str() {
                doc = doc.with_path(p);
            }
            if let Some(s) = source.get("state") {
                doc = doc.with_state_map(s.clone());
            }
            if let Some(m) = source.get("meta") {
                doc = doc.with_meta_map(m.clone());
            }
            doc
        }
    });
    (app.build(), gates, path)
}

async fn get(
    app: &AppHandle,
    path: &str,
    accept: &str,
) -> (u16, String, Value, Option<viewdat::http::Body>) {
    let req = http::Request::get(path)
        .header("Accept", accept)
        .body(Bytes::new())
        .unwrap();
    let res = app.handle(req).await;
    let status = res.status().as_u16();
    let ct = res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let body = res.into_body();
    if ct.contains("ndjson") {
        return (status, ct, Value::Null, Some(body));
    }
    let bytes = body.into_bytes().unwrap();
    (status, ct, serde_json::from_slice(&bytes).unwrap(), None)
}

/// Runs a `progressive` fixture: the NDJSON run and the plain JSON run.
pub async fn run_progressive(fx: &Value) -> Value {
    // NDJSON: release parts one by one in `order`, letting each one's line out before the next.
    let (app, gates, path) = progressive_app(fx, false);
    let (status, _, body, stream) = get(
        &app,
        &path,
        "application/vnd.viewdat+ndjson, application/vnd.viewdat+json;q=0.9",
    )
    .await;
    let progressive = match stream {
        _ if status != 200 => json!({ "error": body["error"]["code"] }),
        None => json!({ "plain": true }),
        Some(mut stream) => {
            let pump = tokio::spawn(async move {
                let mut text = String::new();
                while let Some(chunk) = stream.next().await {
                    text.push_str(std::str::from_utf8(&chunk).unwrap());
                }
                text
            });
            let mut orders = gates.orders.lock().unwrap().clone();
            orders.sort();
            for k in orders {
                gates.release(k);
                tokio::time::timeout(std::time::Duration::from_secs(10), gates.settled(k))
                    .await
                    .unwrap_or_else(|_| panic!("harness: ordered defer part {k} never settled (dropped without its guard?)"));
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            let text = pump.await.unwrap();
            let lines: Vec<Value> = text
                .lines()
                .filter(|l| !l.is_empty())
                .map(|l| serde_json::from_str(l).unwrap())
                .collect();
            json!({ "lines": lines })
        }
    };
    // Plain JSON: everything awaited inline.
    let (app, _, path) = progressive_app(fx, true);
    let (status, _, body, _) = get(&app, &path, "application/vnd.viewdat+json").await;
    let plain = if status == 200 {
        json!({ "document": body })
    } else {
        json!({ "error": body["error"]["code"] })
    };
    json!({ "progressive": progressive, "plain": plain })
}

// ── stream ──────────────────────────────────────────────────────────────────

/// A connection opened by the runner, collecting its messages.
pub struct Conn {
    messages: Arc<Mutex<Vec<Value>>>,
    arrived: Arc<tokio::sync::Notify>,
    reader: tokio::task::JoinHandle<()>,
}

impl Conn {
    /// Waits for `n` messages (woken as each arrives; up to a second), then
    /// briefly for anything more (the README's "nothing else arrives" check),
    /// and returns them all.
    pub async fn take(&self, n: usize) -> Vec<Value> {
        let end = tokio::time::Instant::now() + Duration::from_secs(1);
        loop {
            let arrived = self.arrived.notified();
            if self.messages.lock().unwrap().len() >= n
                || tokio::time::timeout_at(end, arrived).await.is_err()
            {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        std::mem::take(&mut *self.messages.lock().unwrap())
    }
}

impl Drop for Conn {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

/// A connection the runner opened, or the refusal the server answered it with.
pub enum Opened {
    Open(Conn),
    Refused(Value),
}

pub async fn open(app: &AppHandle, c: &Value) -> Opened {
    let q = match c.get("channels").and_then(Value::as_str) {
        Some(ch) => format!("?channels={ch}"),
        None => String::new(),
    };
    let mut req = http::Request::get(format!("/_viewdat/stream{q}"))
        .header("Accept", "text/event-stream")
        .header("Authorization", c["user"].as_str().unwrap_or("u1"));
    if let Some(l) = c.get("lastEventId").and_then(Value::as_str) {
        req = req.header("Last-Event-ID", l);
    }
    if let Some(l) = c.get("locale").and_then(Value::as_str) {
        req = req.header("Viewdat-Locale", l);
    }
    let res = app.handle(req.body(Bytes::new()).unwrap()).await;
    if res.status() != 200 {
        // A refused connection: its status, error code, and Retry-After (when sent).
        let status = res.status().as_u16();
        let retry = res
            .headers()
            .get("retry-after")
            .map(|v| v.to_str().unwrap().to_owned());
        let body: Value = serde_json::from_slice(&res.into_body().into_bytes().unwrap()).unwrap();
        let mut refusal = json!({ "status": status, "error": body["error"]["code"] });
        if let Some(r) = retry {
            refusal["retryAfter"] = json!(r);
        }
        return Opened::Refused(refusal);
    }
    let mut body = res.into_body();
    let messages: Arc<Mutex<Vec<Value>>> = Arc::default();
    let m = messages.clone();
    let arrived = Arc::new(tokio::sync::Notify::new());
    let a = arrived.clone();
    let reader = tokio::spawn(async move {
        let mut buf = String::new();
        while let Some(chunk) = body.next().await {
            buf.push_str(std::str::from_utf8(&chunk).unwrap());
            while let Some(at) = buf.find("\n\n") {
                for line in buf[..at].lines() {
                    if let Some(j) = line.strip_prefix("data: ") {
                        let mut v: Value = serde_json::from_str(j).unwrap();
                        // The time since a channel's last publish varies by run.
                        v.as_object_mut().unwrap().remove("age");
                        m.lock().unwrap().push(v);
                    }
                }
                buf.drain(..at + 2);
            }
            a.notify_waiters();
        }
    });
    Opened::Open(Conn {
        messages,
        arrived,
        reader,
    })
}

/// The fixture's `limits` (stream options of the same names).
pub fn limits(mut o: StreamOptions, l: &Value) -> StreamOptions {
    let n = |k: &str| l.get(k).and_then(Value::as_u64).map(|n| n as usize);
    if let Some(v) = n("maxChannelsPerConnection") {
        o = o.max_channels_per_connection(v);
    }
    if let Some(v) = n("maxConnectionsPerUser") {
        o = o.max_connections_per_user(v);
    }
    if let Some(v) = n("maxConnections") {
        o = o.max_connections(v);
    }
    if let Some(v) = n("maxBufferedBytes") {
        o = o.max_buffered_bytes(v);
    }
    if let Some(v) = n("maxReplay") {
        o = o.max_replay(v);
    }
    if let Some(v) = n("maxConnectionAge") {
        o = o.max_connection_age(Duration::from_millis(v as u64));
    }
    o
}

/// Runs a `stream` fixture; returns the hello, the initial messages, the others, and each step's result, in the fixture's shapes.
pub async fn run_stream(fx: &Value) -> (Value, Value) {
    run_stream_on(fx, None::<MemoryBackend>).await
}

/// Seqs of a Redis run, as offsets from each channel's first baseline (streaming Appendix A.7):
/// a channel's seqs start at the Redis time in ms, not at 1.
#[derive(Default)]
struct Relative {
    bases: HashMap<String, u64>,
}

impl Relative {
    /// A channel's first publish (`seq`) makes the baseline `seq - 1`.
    fn published(&mut self, channel: &str, seq: u64) {
        self.bases.entry(channel.to_owned()).or_insert(seq - 1);
    }

    /// A message with its seqs made relative.
    fn message(&mut self, v: &mut Value) {
        if let (Some(ch), Some(seq)) = (v["channel"].as_str().map(str::to_owned), v["seq"].as_u64())
        {
            let base = *self.bases.entry(ch).or_insert(seq);
            v["seq"] = json!(seq - base);
        }
    }

    /// The fixture's `Last-Event-ID` (`name:seq` pairs, relative) as absolute seqs.
    fn last_event_id(&self, header: &str) -> String {
        header
            .split(',')
            .map(|pair| {
                let Some((name, seq)) = pair.trim().rsplit_once(':') else {
                    return pair.to_owned();
                };
                let decoded = percent_decode(name);
                match (self.bases.get(&decoded), seq.parse::<u64>()) {
                    (Some(base), Ok(n)) => format!("{name}:{}", base + n),
                    _ => pair.to_owned(),
                }
            })
            .collect::<Vec<_>>()
            .join(",")
    }
}

/// Runs a `stream` fixture on an app whose channel backend is `redis` (a Redis backend, compared with relative seqs), or an in-memory one.
pub async fn run_stream_on(
    fx: &Value,
    redis: Option<impl viewdat::ChannelBackend>,
) -> (Value, Value) {
    let mut rel = redis.is_some().then(Relative::default);
    let options = match redis {
        Some(r) => StreamOptions::new().backend(r),
        None => StreamOptions::new().backend(MemoryBackend::new().replay_retention(
            fx["retain"].as_u64().unwrap_or(1000) as usize,
            Duration::ZERO,
            100_000,
        )),
    };
    let allowed: HashSet<String> = fx["authorized"]
        .as_array()
        .map(|a| a.iter().map(|x| x.as_str().unwrap().to_owned()).collect())
        .unwrap_or_default();
    let app = App::new(shop_catalog())
        .mode(mode(fx))
        .logger(Lines::default());
    // `anonymous` fixtures have no auth hook, so every connection is anonymous.
    let app = if fx["anonymous"] == true {
        app
    } else {
        app.auth(|ctx: Ctx| async move {
            Ok(ctx
                .header("authorization")
                .unwrap_or("anonymous")
                .to_owned())
        })
    };
    let app = app.stream(limits(options, &fx["limits"])).channel(
        "*",
        move |_ctx: Ctx, p: ChannelParams| {
            let ok = allowed.contains(&p["*"]);
            async move { ok }
        },
    );
    let app = stub_sections(app, &fx["sections"], &Gates::new(true)).build();
    for h in fx["history"].as_array().into_iter().flatten() {
        let ch = h["channel"].as_str().unwrap();
        let seq = app.publish(ch, ops(&h["ops"])).await.unwrap();
        if let Some(r) = &mut rel {
            r.published(ch, seq);
        }
    }
    let mut connect = fx["connect"].clone();
    if let (Some(r), Some(l)) = (&rel, connect["lastEventId"].as_str()) {
        connect["lastEventId"] = json!(r.last_event_id(l));
    }
    let Opened::Open(main) = open(&app, &connect).await else {
        panic!("the main connection was refused");
    };
    let expect_n = fx["expect"].as_array().map_or(0, Vec::len);
    let mut initial = main.take(expect_n + 1).await;
    let hello = initial.remove(0);
    if let Some(r) = &mut rel {
        initial.iter_mut().for_each(|m| r.message(m));
    }
    let mut conns = vec![Some(main)];
    let mut others = Vec::new();
    for o in fx["others"].as_array().into_iter().flatten() {
        let mut out = o.clone();
        match open(&app, o).await {
            Opened::Open(c) => {
                let n = o["expect"].as_array().unwrap().len();
                let mut init = c.take(n + 1).await;
                init.remove(0);
                if let Some(r) = &mut rel {
                    init.iter_mut().for_each(|m| r.message(m));
                }
                out["expect"] = Value::Array(init);
                conns.push(Some(c));
            }
            Opened::Refused(r) => {
                out["expect"] = r;
                conns.push(None); // keeps `from` indexes aligned with `others`
            }
        }
        others.push(out);
    }
    let mut steps = Vec::new();
    for step in fx["steps"].as_array().into_iter().flatten() {
        if let Some(p) = step.get("publish") {
            let ch = p["channel"].as_str().unwrap();
            let seq = app.publish(ch, ops(&p["ops"])).await.unwrap();
            if let Some(r) = &mut rel {
                r.published(ch, seq);
            }
            steps.push(json!({ "publish": p }));
        } else if let Some(m) = step.get("messages") {
            let from = step["from"].as_u64().unwrap_or(0) as usize;
            let mut got = conns[from]
                .as_ref()
                .expect("a `messages` step names a refused connection")
                .take(m.as_array().unwrap().len())
                .await;
            if let Some(r) = &mut rel {
                got.iter_mut().for_each(|m| r.message(m));
            }
            steps.push(if from > 0 {
                json!({ "messages": got, "from": from })
            } else {
                json!({ "messages": got })
            });
        }
    }
    let mut result = fx.clone();
    result["expect"] = Value::Array(initial);
    if !others.is_empty() {
        result["others"] = Value::Array(others);
    }
    if !steps.is_empty() {
        result["steps"] = Value::Array(steps);
    }
    (hello, result)
}

fn ops(v: &Value) -> Vec<viewdat::Op> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|o| viewdat::Op::from_json(o).unwrap())
        .collect()
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match (
            b[i],
            s.get(i + 1..i + 3)
                .and_then(|h| u8::from_str_radix(h, 16).ok()),
        ) {
            (b'%', Some(v)) => {
                out.push(v);
                i += 3;
            }
            (c, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
