//! The remote ids (`ns/...`) one response shows (sections §8.2): a client refuses a whole page, or an answer's ops, that
//! has one twice. Nothing here does anything in an app without remotes, or in a build without the `remote` feature.

use crate::app::Inner;
use crate::ctx::Ctx;
use crate::error::{Error, Result};
use crate::expand::log_error;
use crate::node::{Element, Node};
use crate::ops::Op;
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
    taken: Mutex<Taken>,
}

#[derive(Default)]
struct Taken {
    /// The ids of the placeholder.
    free: HashSet<String>,
    /// The ids the part has taken.
    mine: HashSet<String>,
}

impl Taken {
    /// Whether something else shows `id`, or this part already.
    fn has(&self, shown: &HashSet<String>, id: &str) -> bool {
        shown.contains(id) && (self.mine.contains(id) || !self.free.contains(id))
    }

    fn take(&mut self, shown: &mut HashSet<String>, id: String) {
        shown.insert(id.clone());
        self.mine.insert(id);
    }

    fn release(&mut self, shown: &mut HashSet<String>, ids: impl IntoIterator<Item = String>) {
        for id in ids {
            self.mine.remove(&id);
            if !self.free.contains(&id) {
                shown.remove(&id);
            }
        }
    }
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
            taken: Mutex::default(),
        })
    }
}

/// Ids an output took.
pub(crate) type Claimed = HashSet<String>;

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

/// Runs `f` with the ids that are shown, and what this part has of them (nothing outside a part).
fn with<R: Default>(ctx: &Ctx, f: impl FnOnce(&mut HashSet<String>, &mut Taken) -> R) -> R {
    #[cfg(feature = "remote")]
    if active(ctx)
        && let Some(sink) = &ctx.remote
    {
        return match part(ctx) {
            Some(p) => sink.with_ids(|shown| f(shown, &mut lock(&p.taken))),
            None => sink.with_ids(|shown| f(shown, &mut Taken::default())),
        };
    }
    let _ = (ctx, f);
    R::default()
}

/// Whether `id` is one this module counts in `ctx`: in the namespace of a remote.
pub(crate) fn counts(ctx: &Ctx, id: &str) -> bool {
    active(ctx) && is_remote(&ctx.inner.app, id)
}

fn is_remote(app: &Inner, id: &str) -> bool {
    #[cfg(feature = "remote")]
    if let Some((ns, _)) = id.split_once('/') {
        return app.remotes.contains_key(ns);
    }
    let _ = (app, id);
    false
}

/// The remote ids in `n`. What a section reference or a defer in it shows isn't there yet.
pub(crate) fn within(ctx: &Ctx, n: &Node, ids: &mut Vec<String>) {
    let Node::Element(e) = n else { return };
    if let Some(id) = e.id.as_deref().filter(|id| is_remote(&ctx.inner.app, id)) {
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
    with(ctx, |shown, part| {
        let mut ids = HashSet::with_capacity(found.len());
        for id in found {
            if ids.contains(&id) || part.has(shown, &id) {
                return Some(Err(Error::new("remote_failed")
                    .with_status(502)
                    .with_message(format!(
                        "another remote section of this response already has the id {id:?}"
                    ))));
            }
            ids.insert(id);
        }
        for id in &ids {
            part.take(shown, id.clone());
        }
        Some(Ok(ids))
    })
    .unwrap_or_else(|| Ok(Claimed::default()))
}

pub(crate) fn release(ctx: &Ctx, claimed: Claimed) {
    with(ctx, |shown, part| part.release(shown, claimed));
}

/// What the part rendered isn't shown after all: its placeholder still is, or its fallback comes next.
pub(crate) fn dropped(ctx: &Ctx) {
    with(ctx, |shown, part| {
        let mine = std::mem::take(&mut part.mine);
        part.release(shown, mine);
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
    if active(ctx) {
        own_in(&ctx.inner.app, e, name, &mut Response(ctx));
    }
}

/// [`own`] for the ops of a batch, in their order: an id is free again once an op took away the node that had it.
pub(crate) fn own_ops(ctx: &Ctx, ops: &mut [Op]) {
    if active(ctx) {
        own_batch(&ctx.inner.app, ops, &mut Response(ctx));
    }
}

/// [`own_ops`] for a published batch, which is checked before any subscriber's response is made.
pub(crate) fn own_published(app: &Inner, ops: &mut [Op]) {
    #[cfg(feature = "remote")]
    if !app.remotes.is_empty() {
        own_batch(app, ops, &mut Published(app, HashSet::new()));
    }
    let _ = (app, ops);
}

/// What takes the ids in nodes the host wrote.
trait Shown {
    /// `false` when it is taken, which is logged.
    fn take(&mut self, id: &str) -> bool;
    fn release(&mut self, id: String);
}

struct Response<'a>(&'a Ctx);

impl Shown for Response<'_> {
    fn take(&mut self, id: &str) -> bool {
        let new = with(self.0, |shown, part| {
            let new = !part.has(shown, id);
            if new {
                part.take(shown, id.to_owned());
            }
            new
        });
        if !new {
            log_error(self.0, &repeated(id));
        }
        new
    }

    fn release(&mut self, id: String) {
        with(self.0, |shown, part| part.release(shown, [id]));
    }
}

#[cfg(feature = "remote")]
struct Published<'a>(&'a Inner, HashSet<String>);

#[cfg(feature = "remote")]
impl Shown for Published<'_> {
    fn take(&mut self, id: &str) -> bool {
        let new = self.1.insert(id.to_owned());
        if !new {
            let msg = format!("publish: {}", repeated(id));
            self.0.logger.error(&msg);
        }
        new
    }

    fn release(&mut self, id: String) {
        self.1.remove(&id);
    }
}

fn repeated(id: &str) -> String {
    format!("two nodes of one response have the remote id {id:?}: the second is sent without it")
}

fn own_in(app: &Inner, e: &mut Element, name: Option<&str>, shown: &mut dyn Shown) {
    if let Some(name) = name
        && e.id.as_deref() != Some(name)
        && is_remote(app, e.id.as_deref().unwrap_or(name))
    {
        e.id = Some(name.to_owned());
    }
    if let Some(id) = e.id.as_deref().filter(|id| is_remote(app, id))
        && !shown.take(id)
    {
        e.id = None;
    }
    let slots = e.slots.iter_mut().flat_map(|(_, list)| list);
    for c in e
        .children
        .iter_mut()
        .chain(slots)
        .chain(e.fallback.as_deref_mut())
    {
        if let Node::Element(c) = c {
            own_in(app, c, None, shown);
        }
    }
}

/// The ids a batch puts in the page.
#[derive(Default)]
struct Batch {
    /// Of each one, the id around it.
    around: HashMap<String, Option<String>>,
    /// The other way round.
    inside: HashMap<String, Vec<String>>,
}

impl Batch {
    fn put(&mut self, id: &str, parent: Option<&str>) {
        self.around.insert(id.to_owned(), parent.map(str::to_owned));
        if let Some(p) = parent {
            self.inside
                .entry(p.to_owned())
                .or_default()
                .push(id.to_owned());
        }
    }

    fn place<'a>(&mut self, n: &'a Node, name: Option<&'a str>, mut parent: Option<&'a str>) {
        let Node::Element(e) = n else { return };
        if let Some(id) = name.or(e.id.as_deref()) {
            self.put(id, parent);
            parent = Some(id);
        }
        let slots = e.slots.iter().flat_map(|(_, list)| list);
        for c in e.children.iter().chain(slots).chain(e.fallback.as_deref()) {
            self.place(c, None, parent);
        }
    }

    fn gone(&mut self, mut ids: Vec<String>, shown: &mut dyn Shown) {
        while let Some(id) = ids.pop() {
            self.around.remove(&id);
            for c in self.inside.remove(&id).unwrap_or_default() {
                if self.around.get(&c).is_some_and(|p| p.as_ref() == Some(&id)) {
                    ids.push(c);
                }
            }
            shown.release(id);
        }
    }
}

fn own_batch(app: &Inner, ops: &mut [Op], shown: &mut dyn Shown) {
    let mut batch = Batch::default();
    let own = |n: &mut Node, name: Option<&str>, shown: &mut dyn Shown| {
        if let Node::Element(e) = n {
            own_in(app, e, name, shown);
        }
    };
    for o in ops {
        match o {
            Op::Insert { parent, nodes, .. } => {
                for n in nodes.iter_mut() {
                    own(n, None, shown);
                    batch.place(n, None, Some(parent));
                }
            }
            Op::Replace { id, node, .. } => {
                let parent = batch.around.get(id).cloned().flatten();
                batch.gone(vec![id.clone()], shown);
                own(node, Some(id), shown);
                batch.place(node, Some(id), parent.as_deref());
            }
            Op::Root { node, .. } => {
                batch.gone(batch.around.keys().cloned().collect(), shown);
                if let Some(node) = node {
                    own(node, None, shown);
                    batch.place(node, None, None);
                }
            }
            Op::Remove { id, .. } => batch.gone(vec![id.clone()], shown),
            Op::Move { id, parent, .. } if batch.around.contains_key(id) => {
                batch.put(id, Some(parent));
            }
            _ => {}
        }
    }
}

/// Before a part takes ids: the document has taken its own, so what it shows never depends on how fast the part is.
pub(crate) async fn ready(ctx: &Ctx) {
    let Some(p) = part(ctx).filter(|p| !p.ready.load(Ordering::Acquire)) else {
        return;
    };
    let mut placeholders = p.placeholders.clone();
    let ids = match placeholders.wait_for(Option::is_some).await {
        Ok(known) => known.as_ref().and_then(|m| m.get(&p.id).cloned()),
        Err(_) => None,
    };
    let Some(ids) = ids else {
        // The document failed, or left the placeholder out: this part's task is being cancelled.
        return std::future::pending().await;
    };
    lock(&p.taken).free.extend(ids);
    p.ready.store(true, Ordering::Release);
}

/// The part is sent: what only its placeholder showed is gone.
pub(crate) fn replaced(ctx: &Ctx) {
    with(ctx, |shown, part| {
        for id in std::mem::take(&mut part.free) {
            if !part.mine.contains(&id) {
                shown.remove(&id);
            }
        }
    });
}
