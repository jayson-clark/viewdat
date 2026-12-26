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
use crate::node::{Defer, Element, Node, SectionRef, Src};
use crate::ops::{Animate, Op};
use crate::remote::ids::Claim;
use crate::util::quoted;
use futures::FutureExt;
use futures::future::{BoxFuture, join_all, join3};
use serde_json::Value;
use std::borrow::Cow;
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
}

/// Receives the defers of a progressive document as expansion meets them.
pub(crate) trait Collect: Send + Sync {
    /// Starts rendering the part. Fails on a second defer with the same id.
    fn collect(&self, d: Defer, at: At, ctx: &Ctx) -> Result<()>;
}

/// Where a node is in the tree being expanded.
#[derive(Clone, Default)]
pub(crate) struct At {
    /// How many section references enclose it.
    pub(crate) depth: u32,
    /// The id of the innermost of them that has one: the `sectionId` of its server actions (sections §5).
    pub(crate) sid: Option<Arc<str>>,
    /// Its path in the source (sections §3.1); `None` unless `$src` is being stamped.
    pub(crate) path: Option<String>,
    /// The id it is put in place of: see [`named`].
    pub(crate) name: Option<String>,
}

impl At {
    /// Where a member of the node is: `children` of `root` at `root.children`, and of a section's output, whose own
    /// path is empty, at `children`.
    fn member(&self, seg: impl std::fmt::Display) -> At {
        At {
            depth: self.depth,
            sid: self.sid.clone(),
            path: self.path.as_ref().map(|p| match p.as_str() {
                "" => seg.to_string(),
                p => format!("{p}.{seg}"),
            }),
            name: None,
        }
    }

    /// The same place, for what stands for the defer `id` there: it isn't in the source.
    fn of_defer(&self, id: &str) -> At {
        At {
            depth: self.depth,
            sid: self.sid.clone(),
            path: None,
            name: Some(id.to_owned()),
        }
    }
}

/// What a node expanded to.
// Short-lived: boxing the node would only add an allocation.
#[allow(clippy::large_enum_variant)]
pub(crate) enum Shown {
    /// The node, a section's output, or a fallback.
    Node(Element),
    /// A section had nothing to show (sections §2), which isn't a failure: a root reference makes the view
    /// empty, a replaced one is removed.
    Nothing,
    /// It failed without a fallback and was removed (production).
    Removed,
}

impl Shown {
    pub(crate) fn into_node(self) -> Option<Element> {
        match self {
            Shown::Node(e) => Some(e),
            Shown::Nothing | Shown::Removed => None,
        }
    }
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
        .map(|v| v.name())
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
    let label = env(ctx).and_then(|e| e.label.as_deref());
    ctx.inner.app.logger.error(&labelled(label, msg));
}

pub(crate) fn log_warn(ctx: &Ctx, msg: &str) {
    let label = env(ctx).and_then(|e| e.label.as_deref());
    ctx.inner.app.logger.warn(&labelled(label, msg));
}

pub(crate) fn labelled<'a>(label: Option<&str>, msg: &'a str) -> Cow<'a, str> {
    match label {
        Some(label) => format!("{label}: {msg}").into(),
        None => msg.into(),
    }
}

fn is_remote_id(ctx: &Ctx, id: &str) -> bool {
    ctx.ids.as_ref().is_some_and(|ids| ids.is_remote(id))
}

/// Takes the remote ids in `out`, the output of a section or a deferred part: see [`RemoteIds::claim`].
fn claim(ctx: &Ctx, out: &Node) -> Result<Option<Claim>> {
    ctx.ids.as_ref().map(|ids| ids.claim(out)).transpose()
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
    if e.id.is_none() && is_remote_id(ctx, name) {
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

/// Expands every section reference in a document.
///
/// With `stamp`, the root of each expansion carries `$src` (sections §3.1): development mode, and the
/// whole-document preview. Without it, nothing about paths is tracked.
pub(crate) async fn expand_document(mut doc: Document, ctx: &Ctx, stamp: bool) -> Result<Document> {
    if let (Some(ids), Some(root)) = (&ctx.ids, &mut doc.root) {
        ids.own(root, None);
    }
    let Some(root) = doc.root.take_if(|r| r.has_refs()) else {
        return Ok(doc);
    };
    let at = At {
        path: stamp.then(|| "root".to_owned()),
        ..At::default()
    };
    match expand_node(root, at, ctx.clone()).await? {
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
    if let Some(ids) = &ctx.ids {
        ids.own_ops(&mut ops);
    }
    if !ops.iter().flat_map(Op::nodes).any(Node::has_refs) {
        return Ok(ops);
    }
    let futs = ops
        .into_iter()
        .map(|o| -> BoxFuture<'static, Result<Option<Op>>> {
            match o {
                Op::Replace {
                    id,
                    node,
                    animate,
                    if_exists,
                } if node.has_refs() => {
                    let written = matches!(node, Node::Element(_));
                    let ctx = ctx.clone();
                    let at = At {
                        name: Some(id.clone()),
                        ..At::default()
                    };
                    let f = expand_node(node, at, ctx.clone());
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
                } if node.has_refs() => {
                    let f = expand_node(node, At::default(), ctx.clone());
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
                } if nodes.iter().any(Node::has_refs) => {
                    let f = expand_list(nodes, At::default(), ctx.clone());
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

fn expand_node(src: Node, at: At, ctx: Ctx) -> BoxFuture<'static, Result<Shown>> {
    match src {
        Node::Section(r) => expand_ref(r, at, ctx, false),
        Node::Defer(d) => expand_defer(d, at, ctx),
        Node::Element(e) => expand_element(e, at, ctx)
            .map(|r| r.map(Shown::Node))
            .boxed(),
    }
}

// ── Deferred parts (streaming §1.3) ─────────────────────────────────────────

fn expand_defer(mut d: Defer, at: At, ctx: Ctx) -> BoxFuture<'static, Result<Shown>> {
    let Some(collect) = env(&ctx).and_then(|e| e.collect.clone()) else {
        return await_defer(d, at, ctx).boxed();
    };
    let mut placeholder = match placeholder_of(&mut d) {
        Ok(p) => p,
        Err(e) => return futures::future::ready(Err(e)).boxed(),
    };
    let id = d.id.clone();
    if let Err(e) = collect.collect(d, at.clone(), &ctx) {
        return futures::future::ready(Err(e)).boxed();
    }
    if let Some(ids) = &ctx.ids {
        ids.own(&mut placeholder, Some(&id));
    }
    expand_for_defer(placeholder, &id, &at, &ctx)
}

/// Expands what stands for the defer `id`: its placeholder, its render, or its fallback. A defer in it has nothing to
/// stream into, and is awaited. A section with nothing to show counts as one that failed: there has to be a node.
fn expand_for_defer(n: Node, id: &str, at: &At, ctx: &Ctx) -> BoxFuture<'static, Result<Shown>> {
    expand_node(n, at.of_defer(id), inline(ctx))
        .map(|r| {
            r.map(|shown| match shown {
                Shown::Nothing => Shown::Removed,
                shown => shown,
            })
        })
        .boxed()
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
    if let Some(own) = n.id_mut() {
        own.get_or_insert_with(|| id.to_owned());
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
pub(crate) async fn resolve_defer(d: &Defer, at: &At, ctx: &Ctx) -> Result<Element> {
    let mut node = run_defer(d, ctx.inner.app.defer_timeout).await?;
    if cant_seal(ctx, &node) {
        return Err(defer_error(d, format_args!("renders {SEALED}")));
    }
    if let Node::Element(e) = &mut node {
        named(ctx, e, &d.id);
    }
    if let Some(ids) = &ctx.ids {
        ids.ready().await;
    }
    let claim = claim(ctx, &node)?;
    let mut e = match expand_for_defer(node, &d.id, at, ctx).await {
        Ok(Shown::Node(e)) => e,
        failed => {
            if let Some(claim) = claim {
                claim.release();
            }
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

/// Expands a defer's fallback, if it has one, in its place (id set).
pub(crate) async fn expand_defer_fallback(d: &Defer, at: &At, ctx: &Ctx) -> Result<Shown> {
    let Some(fb) = &d.fallback else {
        return Ok(Shown::Removed);
    };
    if cant_seal(ctx, fb) {
        return Err(defer_error(d, format_args!("has a fallback with {SEALED}")));
    }
    let mut fb = with_defer_id((**fb).clone(), &d.id);
    if let Some(ids) = &ctx.ids {
        ids.ready().await;
        ids.own(&mut fb, Some(&d.id));
    }
    expand_for_defer(fb, &d.id, at, ctx).await
}

/// A defer outside a progressive document: awaited inline, failures handled like a section's.
async fn await_defer(d: Defer, at: At, ctx: Ctx) -> Result<Shown> {
    let e = match resolve_defer(&d, &at, &ctx).await {
        Ok(n) => return Ok(Shown::Node(n)),
        Err(e) => e,
    };
    if d.fallback.is_some() {
        log_error(&ctx, &format!("{}; using its fallback", e.message()));
        return expand_defer_fallback(&d, &at, &ctx).await;
    }
    if ctx.inner.app.mode == Mode::Development && !lenient(&ctx) {
        return Err(e);
    }
    log_error(&ctx, &format!("{}; removed", e.message()));
    Ok(Shown::Removed)
}

/// `at` is the list's own place (`root.children`); its members are at `at.0`, `at.1`, ...
fn expand_list(list: Vec<Node>, at: At, ctx: Ctx) -> BoxFuture<'static, Result<Vec<Node>>> {
    if !list.iter().any(Node::has_refs) {
        return futures::future::ready(Ok(list)).boxed();
    }
    let futs: Vec<_> = list
        .into_iter()
        .enumerate()
        .map(|(i, n)| expand_node(n, at.member(i), ctx.clone()))
        .collect();
    async move {
        let mut out = Vec::with_capacity(futs.len());
        for r in join_all(futs).await {
            out.extend(r?.into_node().map(Node::Element));
        }
        Ok(out)
    }
    .boxed()
}

fn expand_element(mut e: Element, at: At, ctx: Ctx) -> BoxFuture<'static, Result<Element>> {
    if !e.has_refs() {
        return futures::future::ready(Ok(e)).boxed();
    }
    let children = std::mem::take(&mut e.children);
    let children = expand_list(children, at.member("children"), ctx.clone());
    let slot_names: Vec<_> = e.slots.iter().map(|(k, _)| k.clone()).collect();
    let slots = at.member("slots");
    let slots = join_all(
        std::mem::take(&mut e.slots)
            .into_iter()
            .map(|(name, list)| expand_list(list, slots.member(&name), ctx.clone())),
    );
    let fallback = e
        .fallback
        .take()
        .map(|fb| expand_node(*fb, at.member("fallback"), ctx.clone()));
    async move {
        let fallback = async move {
            match fallback {
                Some(f) => f.await.map(Shown::into_node),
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

/// Expands one reference on its own (`ctx.section()`, a section's preview) into its node.
pub(crate) async fn expand_one(r: SectionRef, at: At, ctx: Ctx) -> Result<Element> {
    match expand_ref(r, at, ctx, true).await? {
        Shown::Node(e) => Ok(e),
        Shown::Nothing | Shown::Removed => unreachable!("strict: a node or an error"),
    }
}

/// Expands one reference. `strict` (for [`expand_one`]) gives a node or an error: a failure without a fallback is one in
/// production too, and so is nothing to show.
fn expand_ref(r: SectionRef, at: At, ctx: Ctx, strict: bool) -> BoxFuture<'static, Result<Shown>> {
    async move {
        let ctx = if strict {
            Ctx { ids: None, ..ctx }
        } else {
            ctx
        };
        // Where its output is. The paths in there are relative to it.
        let within = At {
            depth: at.depth + 1,
            sid: r.id.as_deref().map(Arc::from).or(at.sid),
            path: at.path.as_ref().map(|_| String::new()),
            name: at.name,
        };
        let mut claimed = None;
        let attempt = async {
            let Some(mut out) = render_ref(&r, &within, &ctx).await? else {
                if strict {
                    return Err(section_error("render_failed", &r, "returned no node"));
                }
                return Ok(Shown::Nothing);
            };
            if let Some(name) = &within.name {
                if let Node::Element(e) = &mut out {
                    named(&ctx, e, name);
                }
            } else if let (Some(id), Some(own)) = (&r.id, out.id_mut())
                && is_remote_id(&ctx, id)
            {
                // The id it inherits below counts too.
                own.get_or_insert_with(|| id.clone());
            }
            claimed = claim(&ctx, &out)?;
            match expand_node(out, within, ctx.clone()).await? {
                Shown::Nothing if strict => {
                    let what = "rendered a section with nothing to show";
                    Err(section_error("render_failed", &r, what))
                }
                shown => Ok(shown),
            }
        };
        let mut node = match attempt.await {
            Ok(Shown::Node(e)) => e,
            // Its output is a reference to a section with nothing to show: so has this one.
            Ok(Shown::Nothing) => return Ok(Shown::Nothing),
            // Its output's root failed (production) and was removed.
            Ok(Shown::Removed) => {
                return match r.fallback {
                    Some(fb) => Ok(Shown::Node(as_is(&ctx, *fb, &r.id))),
                    None if strict => {
                        let what = "rendered a section that failed and has no fallback";
                        Err(section_error("render_failed", &r, what))
                    }
                    None => Ok(Shown::Removed),
                };
            }
            Err(e) => {
                if let Some(claim) = claimed {
                    claim.release();
                }
                track(&ctx, ALL_BITS);
                return failed(&r, e, &ctx, strict);
            }
        };
        if let Some(id) = &r.id {
            match &node.id {
                None => node.id = Some(id.clone()),
                Some(own) if own != id && ctx.inner.app.mode == Mode::Development => log_warn(
                    &ctx,
                    &format!(
                        "section \"{}\": the output's id \"{own}\" wins; the reference id \"{id}\" was ignored",
                        r.section
                    ),
                ),
                Some(_) => {}
            }
            stamp_element(&mut node, id);
        }
        // The outermost expansion's `$src` is the one a node keeps (sections §3.1).
        if let Some(path) = at.path {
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

/// Runs the section of `r`, whose output is `within`. `None`: it has nothing to show, which is not a failure (sections §2).
async fn render_ref(r: &SectionRef, within: &At, ctx: &Ctx) -> Result<Option<Node>> {
    if within.depth > MAX_SECTION_DEPTH {
        let what = format!("nested deeper than {MAX_SECTION_DEPTH} references");
        return Err(section_error("section_depth_exceeded", r, what));
    }
    let app = &ctx.inner.app;
    let Some(def) = app.sections.get(&r.section) else {
        return Err(section_error("unknown_section", r, "is not registered"));
    };
    track(ctx, varies_bits(def.varies.as_deref()));
    let params = Value::Object(r.params.clone().unwrap_or_default());
    let (rctx, reads) = ctx.tracked(&within.sid, within.depth);
    let render = (def.render)(rctx, params)
        .map_err(|m| section_error("invalid_params", r, format!("has invalid params: {m}")))?;
    // Later batches of a channel wait for this one, so a published section's time is limited (streaming §2.2.2).
    let rendered = if lenient(ctx) {
        tokio::time::timeout(CHANNEL_SECTION_TIMEOUT, render)
            .await
            .unwrap_or_else(|_| {
                let limit = CHANNEL_SECTION_TIMEOUT.as_secs();
                Err(Error::internal(format!("took longer than {limit} s")))
            })
    } else {
        render.await
    };
    let out = rendered.map_err(|e| {
        let what = format!("threw: {}", e.message());
        section_error("render_failed", r, what).with_source(ErrorSource(e.to_string()))
    })?;
    check_varies(
        &format!("section \"{}\"", r.section),
        def.varies.as_deref(),
        reads.as_deref(),
    )?;
    if out.as_ref().is_some_and(|n| cant_seal(ctx, n)) {
        return Err(section_error(
            "render_failed",
            r,
            format!("renders {SEALED}"),
        ));
    }
    Ok(out)
}

#[derive(Debug)]
struct ErrorSource(String);
impl std::fmt::Display for ErrorSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for ErrorSource {}

/// What a reference that failed with `e` shows: its fallback, or nothing in its place, or the error is its caller's.
fn failed(r: &SectionRef, e: Error, ctx: &Ctx, strict: bool) -> Result<Shown> {
    if let Some(fb) = &r.fallback {
        log_error(
            ctx,
            &format!("{} ({}); using its fallback", e.message(), e.code()),
        );
        return Ok(Shown::Node(as_is(ctx, (**fb).clone(), &r.id)));
    }
    if (ctx.inner.app.mode == Mode::Development && !lenient(ctx)) || strict {
        return Err(e);
    }
    log_error(ctx, &format!("{} ({}); removed", e.message(), e.code()));
    Ok(Shown::Removed)
}

fn section_error(code: &str, r: &SectionRef, what: impl std::fmt::Display) -> Error {
    let name = match &r.id {
        Some(id) => format!("section \"{}\" (id {})", r.section, quoted(id)),
        None => format!("section \"{}\"", r.section),
    };
    Error::new(code).with_message(format!("{name} {what}"))
}

/// A section's fallback, a node the host wrote, with the reference's id.
fn as_is(ctx: &Ctx, mut e: Element, id: &Option<String>) -> Element {
    if e.id.is_none() {
        e.id = id.clone();
    }
    if let Some(ids) = &ctx.ids {
        ids.own_element(&mut e, None);
    }
    e
}

// ── Stamping `sectionId` on server actions (sections §5) ──────────────────────

pub(crate) fn stamp_element(e: &mut Element, sid: &str) {
    for (_, a) in &mut e.on {
        stamp_action(a, sid);
    }
    stamp_nodes(e.nested_mut(), sid);
}

fn stamp_nodes<'a>(nodes: impl IntoIterator<Item = &'a mut Node>, sid: &str) {
    for n in nodes {
        if let Node::Element(e) = n {
            stamp_element(e, sid);
        }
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
    stamp_nodes(o.nodes_mut(), sid);
    if let Op::Update { on, .. } = o {
        for a in on.iter_mut().filter_map(|(_, a)| a.as_mut()) {
            stamp_action(a, sid);
        }
    }
}

// ── Sealed actions in channel output (protocol §7.3.1) ──────────────────────

const SEALED: &str = "a sealed action, which a published batch can't carry (it has no view path to bind the seal to)";

/// Whether `n`, the output of a section or a deferred part, holds a sealed action where there can't be one.
fn cant_seal(ctx: &Ctx, n: &Node) -> bool {
    env(ctx).is_some_and(|e| e.no_sealing) && node_seals(n)
}

/// Whether there is a `seal: true` action in `n`. A reference in it counts for its fallback only, and a defer not at
/// all: what they render is checked once they have.
fn node_seals(n: &Node) -> bool {
    match n {
        Node::Element(e) => element_seals(e),
        Node::Section(r) => r.fallback.as_deref().is_some_and(element_seals),
        Node::Defer(_) => false,
    }
}

fn element_seals(e: &Element) -> bool {
    e.on.iter().any(|(_, a)| action_seals(a)) || e.nested().any(node_seals)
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
    o.nodes().iter().any(node_seals)
        || match o {
            Op::Update { on, .. } => on.iter().any(|(_, a)| a.as_ref().is_some_and(action_seals)),
            Op::Run { action } => action_seals(action),
            _ => false,
        }
}
