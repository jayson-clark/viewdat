//! The remote ids (`ns/...`) one response shows (sections §8.2): a client refuses a whole page, or an answer's ops, that
//! has one twice. Nothing here does anything in an app without remotes, or in a build without the `remote` feature.

use crate::ctx::Ctx;
use crate::error::{Error, Result};
use crate::expand::log_error;
use crate::node::{Element, Node};
use crate::util::lock;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

/// Where an expansion's remote ids are taken.
#[derive(Clone, Default)]
pub(crate) enum Ids {
    /// In its response's.
    #[default]
    Shown,
    /// Inside `ctx.section()`: where its node is put.
    Elsewhere,
    /// In its response's, for a deferred part.
    Part(Arc<Part>),
}

/// The remote ids of each placeholder of a progressive document, by the defer's id.
pub(crate) type Placeholders = HashMap<String, Vec<String>>;

/// What a deferred part may use besides the ids nothing shows: those of the placeholder it replaces.
pub(crate) struct Part {
    id: String,
    /// Known once the document is expanded.
    placeholders: watch::Receiver<Option<Arc<Placeholders>>>,
    ready: AtomicBool,
    /// Ids that are shown, but by the placeholder.
    free: Mutex<HashSet<String>>,
}

impl Part {
    pub(crate) fn new(
        id: String,
        placeholders: watch::Receiver<Option<Arc<Placeholders>>>,
    ) -> Arc<Part> {
        Arc::new(Part {
            id,
            placeholders,
            ready: AtomicBool::new(false),
            free: Mutex::default(),
        })
    }
}

/// Ids an output took.
#[derive(Default)]
pub(crate) struct Claimed {
    ids: HashSet<String>,
    /// Those of `ids` that the placeholder of the part shows.
    freed: HashSet<String>,
}

fn part(ctx: &Ctx) -> Option<&Arc<Part>> {
    match &ctx.env.as_deref()?.ids {
        Ids::Part(p) => Some(p),
        _ => None,
    }
}

/// Whether `ctx` takes remote ids.
pub(crate) fn active(ctx: &Ctx) -> bool {
    #[cfg(feature = "remote")]
    let remotes = ctx.remote.is_some();
    #[cfg(not(feature = "remote"))]
    let remotes = false;
    remotes && !matches!(ctx.env.as_deref().map(|e| &e.ids), Some(Ids::Elsewhere))
}

/// Runs `f` with the ids that are shown and, of those, the ones that are free for this part.
fn with<R: Default>(
    ctx: &Ctx,
    f: impl FnOnce(&mut HashSet<String>, &mut HashSet<String>) -> R,
) -> R {
    #[cfg(feature = "remote")]
    if active(ctx)
        && let Some(sink) = &ctx.remote
    {
        return match part(ctx) {
            Some(p) => sink.with_ids(|shown| f(shown, &mut lock(&p.free))),
            None => sink.with_ids(|shown| f(shown, &mut HashSet::new())),
        };
    }
    let _ = (ctx, f);
    R::default()
}

fn is_remote(ctx: &Ctx, id: &str) -> bool {
    #[cfg(feature = "remote")]
    if let Some((ns, _)) = id.split_once('/') {
        return ctx.inner.app.remotes.contains_key(ns);
    }
    let _ = (ctx, id);
    false
}

/// The remote ids in `n`. What a section reference or a defer in it shows isn't there yet.
pub(crate) fn within(ctx: &Ctx, n: &Node, ids: &mut Vec<String>) {
    let Node::Element(e) = n else { return };
    if let Some(id) = e.id.as_deref().filter(|id| is_remote(ctx, id)) {
        ids.push(id.to_owned());
    }
    let slots = e.slots.iter().flat_map(|(_, list)| list);
    for c in e.children.iter().chain(slots).chain(e.fallback.as_deref()) {
        within(ctx, c, ids);
    }
}

/// Takes the ids in the output of a section or a deferred part, which fails when one of them is shown already. Give them
/// back with [`release`] when the output isn't shown after all.
pub(crate) fn claim(ctx: &Ctx, out: &Node) -> Result<Claimed> {
    if !active(ctx) {
        return Ok(Claimed::default());
    }
    let mut found = Vec::new();
    within(ctx, out, &mut found);
    with(ctx, |shown, free| {
        let mut ids = HashSet::with_capacity(found.len());
        for id in found {
            if ids.contains(&id) || (shown.contains(&id) && !free.contains(&id)) {
                return Some(Err(Error::new("remote_failed")
                    .with_status(502)
                    .with_message(format!(
                        "another remote section of this response already has the id {id:?}"
                    ))));
            }
            ids.insert(id);
        }
        let freed: HashSet<String> = ids.iter().filter_map(|id| free.take(id)).collect();
        shown.extend(ids.iter().cloned());
        Some(Ok(Claimed { ids, freed }))
    })
    .unwrap_or_else(|| Ok(Claimed::default()))
}

pub(crate) fn release(ctx: &Ctx, claimed: Claimed) {
    with(ctx, |shown, free| {
        for id in claimed.ids.difference(&claimed.freed) {
            shown.remove(id);
        }
        free.extend(claimed.freed);
    });
}

/// Takes the ids in a node the host wrote itself, with what `ctx.section()` or `Remote::view` returned among it. There is
/// no fallback to show in place of an id that comes again, so that node goes without one. `name`: the id a `replace` is
/// for, which its node has to have.
pub(crate) fn own(ctx: &Ctx, n: &mut Node, name: Option<&str>) {
    if let Node::Element(e) = n
        && active(ctx)
    {
        own_element(ctx, e, name);
    }
}

pub(crate) fn own_element(ctx: &Ctx, e: &mut Element, name: Option<&str>) {
    if !active(ctx) {
        return;
    }
    if let Some(id) = e.id.as_mut().filter(|id| is_remote(ctx, id)) {
        if let Some(name) = name.filter(|name| *name != id.as_str()) {
            name.clone_into(id);
        }
        let id = id.clone();
        let repeated = is_remote(ctx, &id)
            && with(ctx, |shown, free| {
                let taken = shown.contains(&id) && !free.contains(&id);
                free.remove(&id);
                shown.insert(id.clone());
                taken
            });
        if repeated {
            log_error(
                ctx,
                &format!(
                    "two nodes of one response have the remote id {id:?}: the second is sent without it"
                ),
            );
            e.id = None;
        }
    }
    let slots = e.slots.iter_mut().flat_map(|(_, list)| list);
    for c in e
        .children
        .iter_mut()
        .chain(slots)
        .chain(e.fallback.as_deref_mut())
    {
        own(ctx, c, None);
    }
}

/// Before a part takes ids: the document has taken its own, so what it shows never depends on how fast the part is.
pub(crate) async fn ready(ctx: &Ctx) {
    let Some(p) = part(ctx).filter(|p| !p.ready.load(Ordering::Acquire)) else {
        return;
    };
    let mut placeholders = p.placeholders.clone();
    // An error: the document failed, and this part with it.
    let ids = match placeholders.wait_for(Option::is_some).await {
        Ok(known) => known.as_ref().and_then(|m| m.get(&p.id).cloned()),
        Err(_) => None,
    };
    lock(&p.free).extend(ids.unwrap_or_default());
    p.ready.store(true, Ordering::Release);
}

/// The part is sent: what only its placeholder showed is gone.
pub(crate) fn replaced(ctx: &Ctx) {
    with(ctx, |shown, free| {
        for id in free.drain() {
            shown.remove(&id);
        }
    });
}
