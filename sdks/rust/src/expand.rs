//! Section expansion (sections §3): siblings concurrently with order
//! preserved, recursively to depth 8, ids inherited, failures replaced by
//! their fallback, removed (production), or returned as errors (development,
//! with code `unknown_section`, `invalid_params`, `render_failed`, or
//! `section_depth_exceeded`). Subtrees without references are left untouched.
//!
//! Defers (streaming §1.3) are awaited inline, or, while a progressive
//! document is expanded, collected: their placeholder goes into the tree and
//! the part renders on its own task.

use crate::action::{Action, ActionKind};
use crate::app::{ALL_DIMENSIONS, Dimension};
use crate::ctx::Ctx;
use crate::document::Document;
use crate::encode::Mode;
use crate::error::{Error, Result};
use crate::node::{Defer, Element, Node, SectionRef, Src, has_refs};
use crate::ops::{Animate, Op};
use crate::remote::ids::{self, Claimed, Ids};
use futures::FutureExt;
use futures::future::{BoxFuture, join_all, join3};
use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};

/// A reference in the source is depth 1; a reference in its output depth 2; ... (sections §3).
pub(crate) const MAX_SECTION_DEPTH: u32 = 8;

/// Default timeout of a deferred render (streaming §1.3).
pub(crate) const DEFAULT_DEFER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// How an expansion treats defers and failures, carried by its [`Ctx`]
/// (and so by `ctx.section()` calls inside it).
#[derive(Clone, Default)]
pub(crate) struct Env {
    /// Failures without a fallback are removed and logged even in development
    /// (channel expansion never fails a message, streaming §2.2.2).
    pub(crate) lenient: bool,
    /// The `varies` of every section this expansion renders, nested ones
    /// included, as a bit set; an unregistered or failing section sets every bit.
    pub(crate) track: Option<Arc<AtomicU8>>,
    /// Progressive documents: defers met here are collected, not awaited.
    pub(crate) collect: Option<Arc<dyn Collect>>,
    /// Prefixed to logged messages (`channel "x" seq 3 variant {..}`).
    pub(crate) label: Option<Arc<str>>,
    /// A published batch has no view path to bind a seal to, so a section whose output
    /// holds a sealed action fails (`render_failed`, protocol §7.3.1).
    pub(crate) no_sealing: bool,
    /// Where the remote ids it shows are taken (sections §8.2).
    pub(crate) ids: Ids,
}

/// Receives the defers of a progressive document as expansion meets them.
pub(crate) trait Collect: Send + Sync {
    /// Starts rendering the part. Fails on a second defer with the same id.
    fn collect(&self, d: Defer, sid: Option<Arc<str>>, depth: u32, ctx: &Ctx) -> Result<()>;
}

pub(crate) fn dimension_bit(v: Dimension) -> u8 {
    match v {
        Dimension::Locale => 1,
        Dimension::Timezone => 2,
        Dimension::Platform => 4,
        Dimension::Catalog => 8,
        Dimension::User => 16,
    }
}

/// Every dimension, as a bit set.
pub(crate) const ALL_BITS: u8 = 31;

/// Not a dimension: it tells connections without a user apart, for renders a remote section's platform forbids
/// sharing (sections §8.1). It stays in this process, and is never declared.
pub(crate) const GUEST_BIT: u8 = 32;

pub(crate) fn varies_bits(varies: Option<&[Dimension]>) -> u8 {
    varies
        .unwrap_or(&ALL_DIMENSIONS)
        .iter()
        .fold(0, |b, v| b | dimension_bit(*v))
}

/// Development check of http.md §7: a render read a dimension its `varies` doesn't declare
/// (`500 undeclared_varies`, naming it). `reads` is `None` in production: nothing is tracked.
pub(crate) fn check_varies(
    what: &str,
    declared: Option<&[Dimension]>,
    reads: Option<&AtomicU8>,
) -> Result<()> {
    let Some(reads) = reads else {
        return Ok(());
    };
    let extra = reads.load(Ordering::Relaxed) & !varies_bits(declared);
    if extra == 0 {
        return Ok(());
    }
    let names: Vec<&str> = ALL_DIMENSIONS
        .iter()
        .filter(|v| extra & dimension_bit(**v) != 0)
        .map(|v| match v {
            Dimension::Locale => "locale",
            Dimension::Timezone => "timezone",
            Dimension::Platform => "platform",
            Dimension::Catalog => "catalog",
            Dimension::User => "user",
        })
        .collect();
    Err(Error::new("undeclared_varies").with_message(format!(
        "{what} read {} but its `varies` doesn't declare it: add it to `varies`, or stop reading it (http.md §7)",
        names.join(", ")
    )))
}

fn env(ctx: &Ctx) -> Option<&Env> {
    ctx.env.as_deref()
}

fn track(ctx: &Ctx, bits: u8) {
    if let Some(t) = env(ctx).and_then(|e| e.track.as_ref()) {
        t.fetch_or(bits, Ordering::Relaxed);
    }
}

fn lenient(ctx: &Ctx) -> bool {
    env(ctx).is_some_and(|e| e.lenient)
}

/// Logs through the app's logger, with the env's label.
pub(crate) fn log_error(ctx: &Ctx, msg: &str) {
    let logger = &ctx.inner.app.logger;
    match env(ctx).and_then(|e| e.label.as_deref()) {
        Some(label) => logger.error(&format!("{label}: {msg}")),
        None => logger.error(msg),
    }
}

pub(crate) fn log_warn(ctx: &Ctx, msg: &str) {
    let logger = &ctx.inner.app.logger;
    match env(ctx).and_then(|e| e.label.as_deref()) {
        Some(label) => logger.warn(&format!("{label}: {msg}")),
        None => logger.warn(msg),
    }
}

/// The context for content that can't stream (deferred renders, placeholders): defers there are awaited.
pub(crate) fn inline(ctx: &Ctx) -> Ctx {
    match env(ctx) {
        Some(e) if e.collect.is_some() => ctx.with_env(Some(Arc::new(Env {
            collect: None,
            ..e.clone()
        }))),
        _ => ctx.clone(),
    }
}

/// Gives `e`, which a `replace` or a deferred part puts in place of the node `name`, that id, whatever its output
/// calls it: a client refuses the whole batch otherwise. An `e` without an id gets one here only if `name` counts as a
/// remote id.
fn named(ctx: &Ctx, e: &mut Element, name: &str) {
    if e.id.is_none() && ids::counts(ctx, name) {
        e.id = Some(name.to_owned());
    }
    if let Some(own) = e.id.as_mut().filter(|own| **own != name) {
        if ctx.inner.app.mode == Mode::Development {
            log_warn(
                ctx,
                &format!(
                    "the node put in place of \"{name}\" has the id \"{own}\", which was replaced"
                ),
            );
        }
        name.clone_into(own);
    }
}

fn node_has_refs(n: &Node) -> bool {
    match n {
        Node::Section(_) | Node::Defer(_) => true,
        Node::Element(e) => has_refs(e),
    }
}

/// Expands every section reference in a document.
///
/// With `stamp`, the root of each expansion carries `$src` (sections §3.1): development mode, and the
/// whole-document preview. Without it, nothing about paths is tracked.
pub(crate) async fn expand_document(mut doc: Document, ctx: &Ctx, stamp: bool) -> Result<Document> {
    if let Some(root) = &mut doc.root {
        ids::own(ctx, root, None);
    }
    let Some(root) = doc.root.take_if(|r| node_has_refs(r)) else {
        return Ok(doc);
    };
    let path = stamp.then(|| "root".to_owned());
    let shown = match root {
        Node::Section(r) => expand_ref_shown(r, 1, None, ctx.clone(), false, path, None).await?,
        other => Shown::of(expand_source(other, 0, None, ctx.clone(), path, None).await?),
    };
    match shown {
        Shown::Node(e) => {
            doc.root = Some(Node::Element(e));
            Ok(doc)
        }
        // A root section with nothing to show makes the view empty (sections §2).
        Shown::Nothing => Ok(doc),
        Shown::Removed => Err(Error::new("render_failed")
            .with_message("the document root section failed and has no fallback")),
    }
}

/// Expands the ops of an event's answer or a batch: references in `replace.node`, `root.node`, and `insert.nodes`. Ops
/// left empty are dropped. What the response's remote sections add, their state and channels, comes after (sections §8.1).
pub(crate) async fn expand_ops(ops: Vec<Op>, ctx: &Ctx) -> Result<Vec<Op>> {
    let mut ops = expand_op_nodes(ops, ctx).await?;
    ctx.push_remote_ops(&mut ops);
    Ok(ops)
}

async fn expand_op_nodes(mut ops: Vec<Op>, ctx: &Ctx) -> Result<Vec<Op>> {
    ids::own_ops(ctx, &mut ops);
    let needs = ops.iter().any(|o| match o {
        Op::Replace { node, .. } => node_has_refs(node),
        Op::Root {
            node: Some(node), ..
        } => node_has_refs(node),
        Op::Insert { nodes, .. } => nodes.iter().any(node_has_refs),
        _ => false,
    });
    if !needs {
        return Ok(ops);
    }
    // Like the TS SDK, op expansion starts outside any section: only reference ids set `sectionId`.
    let sid: Option<Arc<str>> = None;
    let futs = ops
        .into_iter()
        .map(|o| -> BoxFuture<'static, Result<Option<Op>>> {
            match o {
                Op::Replace {
                    id,
                    node,
                    animate,
                    if_exists,
                } if node_has_refs(&node) => {
                    let written = matches!(node, Node::Element(_));
                    let ctx = ctx.clone();
                    let f = expand_shown(node, sid.clone(), ctx.clone(), Some(id.clone()));
                    async move {
                        Ok(match f.await? {
                            Shown::Node(mut e) => {
                                if !written {
                                    named(&ctx, &mut e, &id);
                                }
                                Some(Op::Replace {
                                    id,
                                    node: Node::Element(e),
                                    animate,
                                    if_exists,
                                })
                            }
                            // A section with nothing to show now takes away what it showed (sections §2).
                            Shown::Nothing => Some(Op::Remove {
                                id,
                                animate: Animate::Off,
                                if_exists: true,
                            }),
                            Shown::Removed => None,
                        })
                    }
                    .boxed()
                }
                Op::Root {
                    node: Some(node),
                    animate,
                } if node_has_refs(&node) => {
                    let f = expand_shown(node, sid.clone(), ctx.clone(), None);
                    async move {
                        Ok(match f.await? {
                            Shown::Node(e) => Some(Op::Root {
                                node: Some(Node::Element(e)),
                                animate,
                            }),
                            Shown::Nothing => Some(Op::Root {
                                node: None,
                                animate: Animate::Off,
                            }),
                            Shown::Removed => None,
                        })
                    }
                    .boxed()
                }
                Op::Insert {
                    parent,
                    nodes,
                    slot,
                    at,
                    animate,
                } if nodes.iter().any(node_has_refs) => {
                    let f = expand_list(nodes, 0, sid.clone(), ctx.clone(), None);
                    async move {
                        let nodes = f.await?;
                        Ok((!nodes.is_empty()).then_some(Op::Insert {
                            parent,
                            nodes,
                            slot,
                            at,
                            animate,
                        }))
                    }
                    .boxed()
                }
                other => futures::future::ready(Ok(Some(other))).boxed(),
            }
        });
    let mut out = Vec::new();
    for r in join_all(futs).await {
        if let Some(o) = r? {
            out.push(o);
        }
    }
    Ok(out)
}

/// An op's node, expanded: a reference with nothing to show is told from a removed failure.
fn expand_shown(
    src: Node,
    sid: Option<Arc<str>>,
    ctx: Ctx,
    name: Option<String>,
) -> BoxFuture<'static, Result<Shown>> {
    match src {
        Node::Section(r) => expand_ref_shown(r, 1, sid, ctx, false, None, name),
        other => expand_source(other, 0, sid, ctx, None, None)
            .map(|r| r.map(Shown::of))
            .boxed(),
    }
}

/// `path` is where the node is in the source (sections §3.1): `None` when `$src` isn't being stamped. `name`: see
/// [`named`].
fn expand_source(
    src: Node,
    depth: u32,
    sid: Option<Arc<str>>,
    ctx: Ctx,
    path: Option<String>,
    name: Option<String>,
) -> BoxFuture<'static, Result<Option<Element>>> {
    match src {
        Node::Section(r) => expand_ref_shown(r, depth + 1, sid, ctx, false, path, name)
            .map(|r| r.map(Shown::into_node))
            .boxed(),
        Node::Defer(d) => expand_defer(d, depth, sid, ctx),
        Node::Element(e) => expand_element(e, depth, sid, ctx, path)
            .map(|r| r.map(Some))
            .boxed(),
    }
}

// ── Deferred parts (streaming §1.3) ─────────────────────────────────────────

fn expand_defer(
    mut d: Defer,
    depth: u32,
    sid: Option<Arc<str>>,
    ctx: Ctx,
) -> BoxFuture<'static, Result<Option<Element>>> {
    let Some(collect) = env(&ctx).and_then(|e| e.collect.clone()) else {
        return await_defer(d, depth, sid, ctx).boxed();
    };
    let mut placeholder = match placeholder_of(&mut d) {
        Ok(p) => p,
        Err(e) => return futures::future::ready(Err(e)).boxed(),
    };
    let id = d.id.clone();
    if let Err(e) = collect.collect(d, sid.clone(), depth, &ctx) {
        return futures::future::ready(Err(e)).boxed();
    }
    // A defer inside the placeholder has nothing to stream into: it is awaited inline.
    ids::own(&ctx, &mut placeholder, Some(&id));
    expand_source(placeholder, depth, sid, inline(&ctx), None, Some(id))
}

/// Takes the placeholder out of `d`, with the defer's id.
fn placeholder_of(d: &mut Defer) -> Result<Node> {
    let p = std::mem::replace(&mut *d.placeholder, Node::Element(Element::new("")));
    match p {
        Node::Defer(_) => Err(Error::new("invalid_output").with_message(format!(
            "defer \"{}\": the placeholder can't itself be deferred",
            d.id
        ))),
        other => Ok(with_defer_id(other, &d.id)),
    }
}

pub(crate) fn with_defer_id(mut n: Node, id: &str) -> Node {
    match &mut n {
        Node::Element(e) if e.id.is_none() => e.id = Some(id.to_owned()),
        Node::Section(r) if r.id.is_none() => r.id = Some(id.to_owned()),
        _ => {}
    }
    n
}

fn defer_error(d: &Defer, what: impl std::fmt::Display) -> Error {
    Error::new("render_failed").with_message(format!("defer \"{}\" {what}", d.id))
}

/// Runs a defer's future with its timeout (`render_failed` on an error or timeout).
pub(crate) async fn run_defer(d: &Defer, default_timeout: std::time::Duration) -> Result<Node> {
    let fut = d
        .take_render()
        .ok_or_else(|| defer_error(d, "was already rendered (a defer's future runs once)"))?;
    let timeout = d.timeout.unwrap_or(default_timeout);
    match tokio::time::timeout(timeout, fut).await {
        Err(_) => Err(defer_error(
            d,
            format_args!("timed out after {} ms", timeout.as_millis()),
        )),
        Ok(Err(e)) => {
            let msg = format!("threw: {}", e.message());
            Err(defer_error(d, msg).with_source(ErrorSource(e.to_string())))
        }
        Ok(Ok(n)) => Ok(n),
    }
}

/// Renders a deferred part with its timeout, then expands the output inline
/// (nested defers are awaited). The node gets the defer's id; a node with
/// another id is given the defer's id, with a warning in development.
pub(crate) async fn resolve_defer(
    d: &Defer,
    depth: u32,
    sid: Option<Arc<str>>,
    ctx: &Ctx,
) -> Result<Element> {
    let inline = inline(ctx);
    let mut node = run_defer(d, ctx.inner.app.defer_timeout).await?;
    if let Node::Element(e) = &mut node {
        named(ctx, e, &d.id);
    }
    ids::ready(ctx).await;
    let claimed = ids::claim(ctx, &node)?;
    let expanded = expand_source(node, depth, sid, inline, None, Some(d.id.clone())).await;
    let mut e = match expanded {
        Ok(Some(e)) => e,
        failed => {
            ids::release(ctx, claimed);
            failed?;
            return Err(defer_error(
                d,
                "rendered a section that failed and has no fallback",
            ));
        }
    };
    named(ctx, &mut e, &d.id);
    e.id.get_or_insert_with(|| d.id.clone());
    Ok(e)
}

/// Expands a defer's fallback in its place (id set). `None` if the fallback itself failed (production).
pub(crate) async fn expand_defer_fallback(
    d: &Defer,
    depth: u32,
    sid: Option<Arc<str>>,
    ctx: &Ctx,
) -> Result<Option<Element>> {
    let Some(fb) = &d.fallback else {
        return Ok(None);
    };
    let mut fb = with_defer_id((**fb).clone(), &d.id);
    ids::ready(ctx).await;
    ids::own(ctx, &mut fb, Some(&d.id));
    expand_source(fb, depth, sid, inline(ctx), None, Some(d.id.clone())).await
}

/// A defer outside a progressive document: awaited inline, failures handled like a section's.
async fn await_defer(
    d: Defer,
    depth: u32,
    sid: Option<Arc<str>>,
    ctx: Ctx,
) -> Result<Option<Element>> {
    let e = match resolve_defer(&d, depth, sid.clone(), &ctx).await {
        Ok(n) => return Ok(Some(n)),
        Err(e) => e,
    };
    if d.fallback.is_some() {
        log_error(&ctx, &format!("{}; using its fallback", e.message()));
        return expand_defer_fallback(&d, depth, sid, &ctx).await;
    }
    if ctx.inner.app.mode == Mode::Development && !lenient(&ctx) {
        return Err(e);
    }
    log_error(&ctx, &format!("{}; removed", e.message()));
    Ok(None)
}

/// The path of a member of a node at `path`: `root` + `children` is `root.children`, and a path
/// relative to a section's output starts empty (sections §3.1).
fn join(path: &Option<String>, seg: impl std::fmt::Display) -> Option<String> {
    path.as_ref().map(|p| {
        if p.is_empty() {
            seg.to_string()
        } else {
            format!("{p}.{seg}")
        }
    })
}

/// `path` is the list's own (`root.children`); its members are at `path.0`, `path.1`, ...
fn expand_list(
    list: Vec<Node>,
    depth: u32,
    sid: Option<Arc<str>>,
    ctx: Ctx,
    path: Option<String>,
) -> BoxFuture<'static, Result<Vec<Node>>> {
    if !list.iter().any(node_has_refs) {
        return futures::future::ready(Ok(list)).boxed();
    }
    let futs: Vec<_> = list
        .into_iter()
        .enumerate()
        .map(|(i, n)| match n {
            Node::Element(e) if !has_refs(&e) => futures::future::ready(Ok(Some(e))).boxed(),
            other => expand_source(other, depth, sid.clone(), ctx.clone(), join(&path, i), None),
        })
        .collect();
    async move {
        let mut out = Vec::with_capacity(futs.len());
        for r in join_all(futs).await {
            if let Some(e) = r? {
                out.push(Node::Element(e));
            }
        }
        Ok(out)
    }
    .boxed()
}

fn expand_element(
    mut e: Element,
    depth: u32,
    sid: Option<Arc<str>>,
    ctx: Ctx,
    path: Option<String>,
) -> BoxFuture<'static, Result<Element>> {
    if !has_refs(&e) {
        return futures::future::ready(Ok(e)).boxed();
    }
    let children = expand_list(
        std::mem::take(&mut e.children),
        depth,
        sid.clone(),
        ctx.clone(),
        join(&path, "children"),
    );
    let slot_names: Vec<_> = e.slots.iter().map(|(k, _)| k.clone()).collect();
    let slots = join_all(std::mem::take(&mut e.slots).into_iter().map(|(name, l)| {
        let at = join(&join(&path, "slots"), &name);
        expand_list(l, depth, sid.clone(), ctx.clone(), at)
    }));
    let fallback = e.fallback.take().map(|fb| {
        expand_source(
            *fb,
            depth,
            sid.clone(),
            ctx.clone(),
            join(&path, "fallback"),
            None,
        )
    });
    async move {
        let fallback = async move {
            match fallback {
                Some(f) => f.await,
                None => Ok(None),
            }
        };
        let (c, s, f) = join3(children, slots, fallback).await;
        e.children = c?;
        for (name, list) in slot_names.into_iter().zip(s) {
            e.slots.push((name, list?));
        }
        e.fallback = f?.map(|fb| Box::new(Node::Element(fb)));
        Ok(e)
    }
    .boxed()
}

const CHANNEL_SECTION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Expands one reference. `strict` (for `ctx.section`) makes a failure
/// without a fallback an error in production too.
pub(crate) fn expand_ref(
    r: SectionRef,
    depth: u32,
    outer_sid: Option<Arc<str>>,
    ctx: Ctx,
    strict: bool,
    path: Option<String>,
) -> BoxFuture<'static, Result<Option<Element>>> {
    expand_ref_shown(r, depth, outer_sid, ctx, strict, path, None)
        .map(|r| r.map(Shown::into_node))
        .boxed()
}

/// What a reference expanded to.
// Short-lived, like the `Option<Element>` it replaces: boxing the node would only add an allocation.
#[allow(clippy::large_enum_variant)]
pub(crate) enum Shown {
    /// Its output (or its fallback).
    Node(Element),
    /// Its section had nothing to show (sections §2): not a failure. A root reference makes the view
    /// empty, a replaced one is removed.
    Nothing,
    /// It failed without a fallback and was removed (production).
    Removed,
}

impl Shown {
    fn into_node(self) -> Option<Element> {
        match self {
            Shown::Node(e) => Some(e),
            Shown::Nothing | Shown::Removed => None,
        }
    }
    fn of(e: Option<Element>) -> Shown {
        e.map_or(Shown::Removed, Shown::Node)
    }
}

/// [`expand_ref`], telling a section with nothing to show from a removed failure.
pub(crate) fn expand_ref_shown(
    r: SectionRef,
    depth: u32,
    outer_sid: Option<Arc<str>>,
    ctx: Ctx,
    strict: bool,
    path: Option<String>,
    name: Option<String>,
) -> BoxFuture<'static, Result<Shown>> {
    async move {
        let sid: Option<Arc<str>> = r.id.as_deref().map(Arc::from).or(outer_sid);
        let ctx = if strict {
            ctx.with_env(Some(Arc::new(Env {
                ids: Ids::Elsewhere,
                ..env(&ctx).cloned().unwrap_or_default()
            })))
        } else {
            ctx
        };
        let mut claimed = Claimed::default();
        let attempt = async {
            if depth > MAX_SECTION_DEPTH {
                return Err(section_error("section_depth_exceeded", &r, format!("nested deeper than {MAX_SECTION_DEPTH} references")));
            }
            let app = ctx.inner.app.clone();
            let Some(def) = app.sections.get(&r.section) else {
                return Err(section_error("unknown_section", &r, "is not registered".into()));
            };
            track(&ctx, varies_bits(def.varies.as_deref()));
            let params = Value::Object(r.params.clone().unwrap_or_default());
            let (rctx, reads) = ctx.tracked(&sid, depth);
            let fut = (def.render)(rctx, params).map_err(|m| section_error("invalid_params", &r, format!("has invalid params: {m}")))?;
            // Later batches of a channel wait for this one, so a published section's time is limited (streaming §2.2.2).
            let rendered = if lenient(&ctx) {
                tokio::time::timeout(CHANNEL_SECTION_TIMEOUT, fut).await.unwrap_or_else(|_| {
                    Err(Error::internal(format!("took longer than {} s", CHANNEL_SECTION_TIMEOUT.as_secs())))
                })
            } else {
                fut.await
            };
            let out = rendered.map_err(|e| {
                let msg = format!("threw: {}", e.message());
                section_error("render_failed", &r, msg).with_source(ErrorSource(e.to_string()))
            })?;
            check_varies(&format!("section \"{}\"", r.section), def.varies.as_deref(), reads.as_deref())?;
            // Nothing to show is not a failure (sections §2): no fallback, nothing in its place. A
            // `ctx.section()` call needs a node.
            let Some(mut out) = out else {
                if strict {
                    return Err(section_error("render_failed", &r, "returned no node".into()));
                }
                return Ok(None);
            };
            if env(&ctx).is_some_and(|e| e.no_sealing) && node_seals(&out) {
                return Err(section_error(
                    "render_failed",
                    &r,
                    "renders a sealed action, which a published batch can't carry (it has no view path to bind the seal to)".into(),
                ));
            }
            match (&name, &r.id, &mut out) {
                (Some(name), _, Node::Element(e)) => named(&ctx, e, name),
                // The id it inherits below counts too.
                (None, Some(id), Node::Element(Element { id: own, .. }))
                | (None, Some(id), Node::Section(SectionRef { id: own, .. }))
                    if own.is_none() && ids::counts(&ctx, id) =>
                {
                    *own = Some(id.clone());
                }
                _ => {}
            }
            claimed = ids::claim(&ctx, &out)?;
            let at = path.as_ref().map(|_| String::new());
            // Its output is a reference to a section with nothing to show: so has this one.
            if let Node::Section(inner) = out {
                return Ok(
                    match expand_ref_shown(inner, depth + 1, sid.clone(), ctx.clone(), false, at, name).await? {
                        // A `ctx.section()` call needs a node.
                        Shown::Nothing if strict => {
                            return Err(section_error(
                                "render_failed",
                                &r,
                                "rendered a section with nothing to show".into(),
                            ));
                        }
                        Shown::Nothing => None,
                        Shown::Node(e) => Some(Some(e)),
                        Shown::Removed => Some(None),
                    },
                );
            }
            expand_source(out, depth, sid.clone(), ctx.clone(), at, name).await.map(Some)
        };
        let node = match attempt.await {
            Ok(None) => return Ok(Shown::Nothing),
            Ok(Some(n)) => n,
            Err(e) => {
                ids::release(&ctx, claimed);
                track(&ctx, ALL_BITS);
                return failed(&r, e, &ctx, strict).map(Shown::of);
            }
        };
        let Some(mut node) = node else {
            // Its output root failed (production) and was removed.
            return Ok(Shown::of(r.fallback.map(|fb| as_is(&ctx, *fb, &r.id))));
        };
        if let Some(id) = &r.id {
            match &node.id {
                None => node.id = Some(id.clone()),
                Some(own) if own != id && ctx.inner.app.mode == Mode::Development => log_warn(&ctx, &format!(
                    "section \"{}\": the output's id \"{own}\" wins; the reference id \"{id}\" was ignored",
                    r.section
                )),
                Some(_) => {}
            }
            stamp_element(&mut node, id);
        }
        // The outermost expansion's `$src` is the one a node keeps (sections §3.1).
        if let Some(path) = path {
            node.src = Some(Src {
                section: r.section.clone(),
                reference: r.id.clone(),
                path,
            });
        }
        Ok(Shown::Node(node))
    }
    .boxed()
}

#[derive(Debug)]
struct ErrorSource(String);
impl std::fmt::Display for ErrorSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for ErrorSource {}

fn failed(r: &SectionRef, e: Error, ctx: &Ctx, strict: bool) -> Result<Option<Element>> {
    if let Some(fb) = &r.fallback {
        log_error(
            ctx,
            &format!("{} ({}); using its fallback", e.message(), e.code()),
        );
        return Ok(Some(as_is(ctx, (**fb).clone(), &r.id)));
    }
    if (ctx.inner.app.mode == Mode::Development && !lenient(ctx)) || strict {
        return Err(e);
    }
    log_error(ctx, &format!("{} ({}); removed", e.message(), e.code()));
    Ok(None)
}

fn section_error(code: &str, r: &SectionRef, what: String) -> Error {
    let name = match &r.id {
        Some(id) => format!("section \"{}\" (id \"{id}\")", r.section),
        None => format!("section \"{}\"", r.section),
    };
    Error::new(code).with_message(format!("{name} {what}"))
}

/// A section's fallback, a node the host wrote, with the reference's id.
fn as_is(ctx: &Ctx, mut e: Element, id: &Option<String>) -> Element {
    if e.id.is_none() {
        e.id = id.clone();
    }
    ids::own_element(ctx, &mut e, None);
    e
}

// ── Stamping `sectionId` on server actions (sections §5) ──────────────────────

pub(crate) fn stamp_element(e: &mut Element, sid: &str) {
    for (_, a) in &mut e.on {
        stamp_action(a, sid);
    }
    for c in &mut e.children {
        if let Node::Element(c) = c {
            stamp_element(c, sid);
        }
    }
    for (_, list) in &mut e.slots {
        for c in list {
            if let Node::Element(c) = c {
                stamp_element(c, sid);
            }
        }
    }
    if let Some(fb) = &mut e.fallback
        && let Node::Element(fb) = &mut **fb
    {
        stamp_element(fb, sid);
    }
}

fn stamp_action(a: &mut Action, sid: &str) {
    match &mut a.kind {
        ActionKind::Server(s) => {
            if s.section_id.is_none() {
                s.section_id = Some(sid.to_owned());
            }
            if let Some(e) = &mut s.on_error {
                stamp_action(e, sid);
            }
            for o in &mut s.optimistic {
                stamp_op(o, sid);
            }
        }
        ActionKind::Sequence { actions } => {
            for x in actions {
                stamp_action(x, sid);
            }
        }
        ActionKind::Apply { ops } => {
            for o in ops {
                stamp_op(o, sid);
            }
        }
        _ => {}
    }
}

fn stamp_op(o: &mut Op, sid: &str) {
    match o {
        Op::Replace {
            node: Node::Element(e),
            ..
        }
        | Op::Root {
            node: Some(Node::Element(e)),
            ..
        } => stamp_element(e, sid),
        Op::Insert { nodes, .. } => {
            for n in nodes {
                if let Node::Element(e) = n {
                    stamp_element(e, sid);
                }
            }
        }
        Op::Update { on, .. } => {
            for (_, a) in on.iter_mut() {
                if let Some(a) = a {
                    stamp_action(a, sid);
                }
            }
        }
        _ => {}
    }
}

// ── Sealed actions in channel output (protocol §7.3.1) ──────────────────────

/// Whether a section's own output has a `seal: true` action. A reference in it counts for its fallback only: what
/// it renders is checked when it expands.
fn node_seals(n: &Node) -> bool {
    match n {
        Node::Element(e) => element_seals(e),
        Node::Section(r) => r.fallback.as_deref().is_some_and(element_seals),
        Node::Defer(_) => false,
    }
}

fn element_seals(e: &Element) -> bool {
    e.on.iter().any(|(_, a)| action_seals(a))
        || e.children.iter().any(node_seals)
        || e.slots.iter().any(|(_, l)| l.iter().any(node_seals))
        || e.fallback.as_deref().is_some_and(node_seals)
}

fn action_seals(a: &Action) -> bool {
    match &a.kind {
        ActionKind::Server(s) => {
            s.seal
                || s.on_error.as_deref().is_some_and(action_seals)
                || s.optimistic.iter().any(op_seals)
        }
        ActionKind::Sequence { actions } => actions.iter().any(action_seals),
        ActionKind::Apply { ops } => ops.iter().any(op_seals),
        _ => false,
    }
}

fn op_seals(o: &Op) -> bool {
    match o {
        Op::Replace { node, .. }
        | Op::Root {
            node: Some(node), ..
        } => node_seals(node),
        Op::Insert { nodes, .. } => nodes.iter().any(node_seals),
        Op::Update { on, .. } => on.iter().any(|(_, a)| a.as_ref().is_some_and(action_seals)),
        Op::Run { action } => action_seals(action),
        _ => false,
    }
}
