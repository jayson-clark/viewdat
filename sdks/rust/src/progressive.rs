//! Progressive documents (streaming §1): the document with its placeholders
//! and `deferred`, then one `{"ops":[replace]}` line per deferred part, in
//! completion order. Parts start as soon as expansion meets them, each on its
//! own task; a part whose placeholder doesn't make it into the output, and
//! every part of a response the client abandons, is cancelled by aborting
//! (dropping) its task.

use crate::app::AppHandle;
use crate::ctx::Ctx;
use crate::document::Document;
use crate::error::{Error, Result};
use crate::expand::{
    Collect, Env, expand_defer_fallback, expand_document, inline, log_error, resolve_defer,
    stamp_element,
};
use crate::ids::{self, Ids, Part, Placeholders};
use crate::node::{Defer, Element, Node};
use crate::ops::{Animate, Op};
use bytes::Bytes;
use futures::FutureExt;
use std::collections::{HashMap, HashSet};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use tokio::sync::{mpsc, watch};
use tokio::task::AbortHandle;

/// `application/vnd.viewdat+ndjson`.
pub const NDJSON_CONTENT_TYPE: &str = "application/vnd.viewdat+ndjson";

/// A finished part: its id and line (`None`: the id stays unresolved).
type Done = (String, Option<String>);

/// How a part seals its actions (protocol §7.3.1): with the document's own path, like line 1.
#[derive(Clone)]
struct Seal {
    #[cfg(feature = "sealing")]
    path: Option<String>,
}

/// Collects a progressive document's defers and renders each on its own task.
pub(crate) struct Parts {
    app: AppHandle,
    validate: bool,
    seal: Seal,
    tasks: Mutex<HashMap<String, AbortHandle>>,
    /// The remote ids each placeholder shows, once the document is expanded.
    placeholders: watch::Sender<Option<Arc<Placeholders>>>,
    tx: mpsc::UnboundedSender<Done>,
    rx: Mutex<Option<mpsc::UnboundedReceiver<Done>>>,
}

impl Parts {
    fn abort_all(&self) {
        for h in self
            .tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
        {
            h.abort();
        }
    }

    fn abort(&self, id: &str) {
        if let Some(h) = self.tasks.lock().unwrap_or_else(|e| e.into_inner()).get(id) {
            h.abort();
        }
    }

    fn ids(&self) -> HashSet<String> {
        self.tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect()
    }
}

/// The last reference to the parts is gone: the response was abandoned
/// (the request future dropped mid-expansion, or the body dropped), so every
/// part still rendering is cancelled.
impl Drop for Parts {
    fn drop(&mut self) {
        self.abort_all();
    }
}

impl Collect for Parts {
    fn collect(&self, d: Defer, sid: Option<Arc<str>>, depth: u32, ctx: &Ctx) -> Result<()> {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        if tasks.contains_key(&d.id) {
            return Err(Error::new("invalid_output")
                .with_message(format!("two defers have the id \"{}\"", d.id)));
        }
        let id = d.id.clone();
        let mut ctx = inline(ctx);
        if ids::active(&ctx) {
            ctx = ctx.with_env(Some(Arc::new(Env {
                ids: Ids::Part(Part::new(id.clone(), self.placeholders.subscribe())),
                ..ctx.env.as_deref().cloned().unwrap_or_default()
            })));
        }
        let (tx, app, validate, seal) = (
            self.tx.clone(),
            self.app.clone(),
            self.validate,
            self.seal.clone(),
        );
        let task = tokio::spawn(async move {
            let id = d.id.clone();
            let line = std::panic::AssertUnwindSafe(render_part(
                &app, d, sid, depth, &ctx, validate, &seal,
            ))
            .catch_unwind()
            .await
            .unwrap_or_else(|_| {
                log_error(
                    &ctx,
                    &format!("defer \"{id}\" panicked; the id stays unresolved"),
                );
                None
            });
            let sent = line.is_some();
            let _ = tx.send((id, line));
            // Only now: another part that takes the placeholder's ids has to come after this one.
            if sent {
                ids::replaced(&ctx);
            } else {
                ids::dropped(&ctx);
            }
        });
        tasks.insert(id, task.abort_handle());
        Ok(())
    }
}

/// One deferred part as an NDJSON line, its fallback's line if it fails, or
/// `None`: the id stays unresolved (streaming §1.3).
async fn render_part(
    app: &AppHandle,
    d: Defer,
    sid: Option<Arc<str>>,
    depth: u32,
    ctx: &Ctx,
    validate: bool,
    #[cfg_attr(not(feature = "sealing"), allow(unused_variables))] seal: &Seal,
) -> Option<String> {
    let line = |mut node: Element| -> Result<String> {
        if let Some(sid) = &sid {
            stamp_element(&mut node, sid);
        }
        let mut ops = vec![Op::Replace {
            id: d.id.clone(),
            node: Node::Element(node),
            animate: Animate::Off,
            if_exists: false,
        }];
        // A remote section rendered in this part adds its state and channels after it (sections §8.1).
        ctx.push_remote_ops(&mut ops);
        let mut enc = app.encoder(ctx.client_info(), validate);
        #[cfg(feature = "sealing")]
        {
            enc = enc.sealing(app.inner.sealing.clone(), seal.path.clone());
        }
        let ops = enc.ops(&ops)?;
        if ops == "[]" {
            return Err(Error::new("catalog_incompatible").with_message(format!(
                "defer \"{}\": the rendered node isn't available at the client's catalog",
                d.id
            )));
        }
        Ok(format!("{{\"ops\":{ops}}}"))
    };
    let error = match resolve_defer(&d, depth, sid.clone(), ctx).await {
        Ok(node) => match line(node) {
            Ok(l) => return Some(l),
            Err(e) => e,
        },
        Err(e) => e,
    };
    ids::dropped(ctx);
    let msg = error.message().to_owned();
    if d.fallback.is_some() {
        log_error(ctx, &format!("{msg}; using its fallback"));
        match expand_defer_fallback(&d, depth, sid.clone(), ctx).await {
            Ok(Some(fb)) => match line(fb) {
                Ok(l) => return Some(l),
                Err(e) => {
                    log_error(
                        ctx,
                        &format!(
                            "defer \"{}\": its fallback failed too ({e}); the id stays unresolved",
                            d.id
                        ),
                    );
                    return None;
                }
            },
            Ok(None) => {}
            Err(e) => {
                log_error(
                    ctx,
                    &format!(
                        "defer \"{}\": its fallback failed too ({e}); the id stays unresolved",
                        d.id
                    ),
                );
                return None;
            }
        }
    }
    log_error(ctx, &format!("{msg}; the id stays unresolved"));
    None
}

/// A progressive document: line 1 (with `deferred`), and the parts to come.
pub(crate) struct Progressive {
    pub(crate) deferred: Vec<String>,
    parts: Arc<Parts>,
    rx: mpsc::UnboundedReceiver<Done>,
}

impl Progressive {
    /// The lines after line 1, as they complete.
    pub(crate) fn into_stream(self, first: String, encoding: Option<&'static str>) -> NdjsonBody {
        #[cfg(not(feature = "compression"))]
        let _ = encoding;
        let mut first = first;
        first.push('\n');
        NdjsonBody {
            first: Some(first),
            remaining: self.deferred.iter().cloned().collect(),
            parts: self.parts,
            rx: self.rx,
            #[cfg(feature = "compression")]
            z: encoding.map(crate::compress::LineEncoder::new),
            done: false,
        }
    }
}

/// Expands a view for a progressive response: defers are collected and
/// started as they're met, the document is encoded with their placeholders,
/// and each part becomes one line as it completes. Returns the encoded
/// document, and the parts when any are deferred (otherwise the document is
/// plain JSON).
pub(crate) async fn render(
    app: &AppHandle,
    doc: Document,
    ctx: &Ctx,
    validate: bool,
) -> Result<(String, Option<Progressive>)> {
    let (tx, rx) = mpsc::unbounded_channel();
    let seal = Seal {
        #[cfg(feature = "sealing")]
        path: crate::seal::routed_path(doc.path.as_deref().unwrap_or("/")),
    };
    let parts = Arc::new(Parts {
        app: app.clone(),
        validate,
        seal,
        tasks: Mutex::default(),
        placeholders: watch::Sender::new(None),
        tx,
        rx: Mutex::new(Some(rx)),
    });
    let pctx = ctx.with_env(Some(Arc::new(Env {
        collect: Some(parts.clone()),
        ..Env::default()
    })));
    let doc = match expand_document(doc, &pctx, app.inner.mode == crate::Mode::Development).await {
        Ok(mut d) => {
            ctx.merge_remote(&mut d);
            d
        }
        Err(e) => {
            parts.abort_all();
            return Err(e);
        }
    };
    let ids = parts.ids();
    let mut enc = app.encoder(ctx.client_info(), validate).watch(ids.clone());
    let json = match enc.document(&doc) {
        Ok(j) => j,
        Err(e) => {
            parts.abort_all();
            return Err(e);
        }
    };
    if ids.is_empty() {
        return Ok((json, None));
    }
    // Pending ids in document order; a part whose placeholder didn't make it into the output is cancelled.
    let written = enc.written();
    let mut deferred = Vec::new();
    if let Some(root) = &doc.root {
        deferred_ids(root, &written, &mut deferred);
    }
    for id in &ids {
        if !deferred.contains(id) {
            parts.abort(id);
        }
    }
    if ids::active(ctx) {
        let mut shown = Placeholders::new();
        if let Some(root) = &doc.root {
            placeholder_ids(ctx, root, &deferred, &mut shown);
        }
        parts.placeholders.send_replace(Some(Arc::new(shown)));
    }
    if deferred.is_empty() {
        return Ok((json, None));
    }
    let mut first = String::with_capacity(json.len() + 32 * deferred.len());
    first.push_str(&json[..json.len() - 1]);
    first.push_str(",\"deferred\":[");
    for (i, id) in deferred.iter().enumerate() {
        if i > 0 {
            first.push(',');
        }
        let mut w = crate::json::Writer::with_capacity(id.len() + 2);
        w.str(id);
        first.push_str(&w.into_string());
    }
    first.push_str("]}");
    let rx = parts
        .rx
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
        .expect("taken once");
    Ok((
        first,
        Some(Progressive {
            deferred,
            parts,
            rx,
        }),
    ))
}

/// The remote ids in each node of `n` that is a placeholder: one with an id of `defers`, the parts still to come.
fn placeholder_ids(ctx: &Ctx, n: &Node, defers: &[String], out: &mut Placeholders) {
    let Node::Element(e) = n else { return };
    if let Some(id) = e.id.as_ref().filter(|id| defers.contains(*id)) {
        let ids = out.entry(id.clone()).or_default();
        ids::within(ctx, n, ids);
    }
    let slots = e.slots.iter().flat_map(|(_, list)| list);
    for c in e.children.iter().chain(slots).chain(e.fallback.as_deref()) {
        placeholder_ids(ctx, c, defers, out);
    }
}

/// Ids of `found` in document order: depth first, a node before its children, then its slots by name, then its fallback.
fn deferred_ids(n: &Node, found: &HashSet<String>, out: &mut Vec<String>) {
    let Node::Element(e) = n else {
        return;
    };
    if let Some(id) = &e.id
        && found.contains(id)
        && !out.contains(id)
    {
        out.push(id.clone());
    }
    for c in &e.children {
        deferred_ids(c, found, out);
    }
    let mut slots: Vec<_> = e.slots.iter().collect();
    slots.sort_by(|a, b| a.0.cmp(&b.0));
    for (_, list) in slots {
        for c in list {
            deferred_ids(c, found, out);
        }
    }
    if let Some(fb) = &e.fallback {
        deferred_ids(fb, found, out);
    }
}

/// The NDJSON body: line 1, then each deferred part's line as it completes.
/// Dropping it (the client went away) cancels the parts still rendering.
pub(crate) struct NdjsonBody {
    first: Option<String>,
    remaining: HashSet<String>,
    parts: Arc<Parts>,
    rx: mpsc::UnboundedReceiver<Done>,
    #[cfg(feature = "compression")]
    z: Option<crate::compress::LineEncoder>,
    done: bool,
}

impl NdjsonBody {
    fn out(&mut self, bytes: Vec<u8>) -> Bytes {
        #[cfg(feature = "compression")]
        if let Some(z) = &mut self.z {
            return Bytes::from(z.write(&bytes));
        }
        Bytes::from(bytes)
    }

    fn end(&mut self) -> Option<Bytes> {
        self.done = true;
        #[cfg(feature = "compression")]
        if let Some(z) = self.z.take() {
            return Some(Bytes::from(z.finish()));
        }
        None
    }
}

impl futures::Stream for NdjsonBody {
    type Item = Bytes;
    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Bytes>> {
        let this = self.get_mut();
        if this.done {
            return Poll::Ready(None);
        }
        if let Some(first) = this.first.take() {
            return Poll::Ready(Some(this.out(first.into_bytes())));
        }
        loop {
            if this.remaining.is_empty() {
                return Poll::Ready(this.end());
            }
            match this.rx.poll_recv(cx) {
                Poll::Pending => return Poll::Pending,
                // Every part's task is gone (cannot happen while `parts` holds a sender).
                Poll::Ready(None) => return Poll::Ready(this.end()),
                Poll::Ready(Some((id, line))) => {
                    if !this.remaining.remove(&id) {
                        continue;
                    }
                    if let Some(mut line) = line {
                        line.push('\n');
                        return Poll::Ready(Some(this.out(line.into_bytes())));
                    }
                }
            }
        }
    }
}

impl Drop for NdjsonBody {
    fn drop(&mut self) {
        self.parts.abort_all();
    }
}

/// Whether an Accept header takes progressive documents (streaming §1.1): ndjson listed with a non-zero q.
pub(crate) fn accepts_ndjson(accept: Option<&str>) -> bool {
    let Some(accept) = accept.filter(|a| a.contains("ndjson")) else {
        return false;
    };
    for part in accept.split(',') {
        let mut it = part.trim().split(';');
        let t = it.next().unwrap_or("").trim();
        if !t.eq_ignore_ascii_case(NDJSON_CONTENT_TYPE) {
            continue;
        }
        return it
            .map(str::trim)
            .find_map(|p| p.strip_prefix("q="))
            .is_none_or(|q| q.trim().parse::<f64>().unwrap_or(0.0) > 0.0);
    }
    false
}
