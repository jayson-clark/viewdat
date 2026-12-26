//! The remote ids of a response (sections §8.2).

use super::failed;
use crate::app::Inner;
use crate::error::Result;
use crate::expand::labelled;
use crate::node::{Element, Node};
use crate::ops::Op;
use crate::util::{lock, quoted};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::{OnceCell, watch};

/// The remote ids (`ns/...`) one response shows (sections §8.2): a client refuses a whole page, or an answer's ops, that
/// has one twice.
pub(crate) struct RemoteIds {
    app: Arc<Inner>,
    /// Starts its messages, like those of [`log_error`](crate::expand::log_error).
    label: Option<Arc<str>>,
    /// Every id the response shows, whichever part of it does.
    shown: Arc<Mutex<HashSet<String>>>,
    own: Mutex<Own>,
    /// For a deferred part.
    placeholder: Option<Placeholder>,
}

/// What one document, answer, or deferred part has of the ids shown.
#[derive(Default)]
struct Own {
    /// The ids it has taken.
    taken: HashSet<String>,
    /// For a deferred part: the ids of the placeholder it replaces, which it may use too.
    placeholder: HashSet<String>,
}

/// The placeholder a deferred part replaces.
struct Placeholder {
    id: String,
    all: watch::Receiver<Option<Arc<Placeholders>>>,
    /// Set once its ids are known.
    ready: OnceCell<()>,
}

/// The remote ids of each placeholder of a progressive document, by the defer's id. Known once the document is expanded.
pub(crate) type Placeholders = HashMap<String, Vec<String>>;

/// The ids an output took, to give back when it isn't shown after all.
pub(crate) struct Claim {
    of: Arc<RemoteIds>,
    ids: HashSet<String>,
}

impl Claim {
    pub(crate) fn release(self) {
        self.of.lock().release(self.ids);
    }
}

/// Both sets of ids, locked: a part takes its ids while others take theirs.
struct Locked<'a> {
    shown: MutexGuard<'a, HashSet<String>>,
    own: MutexGuard<'a, Own>,
}

impl Locked<'_> {
    fn is_taken(&self, id: &str) -> bool {
        self.shown.contains(id)
            && (self.own.taken.contains(id) || !self.own.placeholder.contains(id))
    }

    fn take(&mut self, id: &str) {
        self.shown.insert(id.to_owned());
        self.own.taken.insert(id.to_owned());
    }

    fn release(&mut self, ids: impl IntoIterator<Item = String>) {
        for id in ids {
            self.own.taken.remove(&id);
            if !self.own.placeholder.contains(&id) {
                self.shown.remove(&id);
            }
        }
    }
}

impl RemoteIds {
    pub(crate) fn new(app: Arc<Inner>, label: Option<Arc<str>>) -> Arc<RemoteIds> {
        Arc::new(RemoteIds {
            app,
            label,
            shown: Arc::default(),
            own: Mutex::default(),
            placeholder: None,
        })
    }

    /// For the part of a progressive response that replaces the placeholder `id`: it may use the ids in there too.
    pub(crate) fn for_part(
        &self,
        id: String,
        all: watch::Receiver<Option<Arc<Placeholders>>>,
    ) -> Arc<RemoteIds> {
        Arc::new(RemoteIds {
            app: self.app.clone(),
            label: self.label.clone(),
            shown: self.shown.clone(),
            own: Mutex::default(),
            placeholder: Some(Placeholder {
                id,
                all,
                ready: OnceCell::new(),
            }),
        })
    }

    fn lock(&self) -> Locked<'_> {
        Locked {
            shown: lock(&self.shown),
            own: lock(&self.own),
        }
    }

    /// Before a part takes ids: the document has taken its own, so what it shows never depends on how fast the part is.
    pub(crate) async fn ready(&self) {
        let Some(p) = &self.placeholder else { return };
        p.ready
            .get_or_init(|| async {
                let mut all = p.all.clone();
                let ids = match all.wait_for(Option::is_some).await {
                    Ok(all) => all.as_ref().and_then(|all| all.get(&p.id).cloned()),
                    Err(_) => None,
                };
                match ids {
                    Some(ids) => lock(&self.own).placeholder.extend(ids),
                    // The document failed, or left the placeholder out: this part's task is being cancelled.
                    None => std::future::pending().await,
                }
            })
            .await;
    }

    /// The part is sent: what only its placeholder showed is gone.
    pub(crate) fn replaced(&self) {
        let mut l = self.lock();
        for id in std::mem::take(&mut l.own.placeholder) {
            if !l.own.taken.contains(&id) {
                l.shown.remove(&id);
            }
        }
    }

    /// What the part rendered isn't shown after all: its placeholder still is, or its fallback comes next.
    pub(crate) fn dropped(&self) {
        let mut l = self.lock();
        let taken = std::mem::take(&mut l.own.taken);
        l.release(taken);
    }

    /// Whether `id` is in the namespace of a remote.
    pub(crate) fn is_remote(&self, id: &str) -> bool {
        id.split_once('/')
            .is_some_and(|(ns, _)| self.app.remotes.contains_key(ns))
    }

    /// The remote ids in `n`.
    pub(crate) fn within(&self, n: &Node) -> Vec<String> {
        let mut ids = Vec::new();
        n.walk(&mut |n| {
            if let Node::Element(Element { id: Some(id), .. }) = n
                && self.is_remote(id)
            {
                ids.push(id.clone());
            }
        });
        ids
    }

    /// Takes the ids in the output of a section or a deferred part, which fails when one of them is shown already.
    pub(crate) fn claim(self: &Arc<Self>, out: &Node) -> Result<Claim> {
        let found = self.within(out);
        let mut l = self.lock();
        let mut ids = HashSet::with_capacity(found.len());
        for id in found {
            if ids.contains(&id) || l.is_taken(&id) {
                return Err(failed(format!(
                    "another remote section of this response already has the id {}",
                    quoted(&id)
                )));
            }
            ids.insert(id);
        }
        for id in &ids {
            l.take(id);
        }
        Ok(Claim {
            of: self.clone(),
            ids,
        })
    }

    /// Takes the ids in a node the host wrote itself, with what `ctx.section()` or `Remote::view` returned among it.
    /// There is no fallback to show in place of an id that comes again, so that node goes without one. `name`: the id a
    /// `replace` is for, which its node has to have.
    pub(crate) fn own(&self, n: &mut Node, name: Option<&str>) {
        if let Node::Element(e) = n {
            self.own_element(e, name);
        }
    }

    pub(crate) fn own_element(&self, e: &mut Element, name: Option<&str>) {
        if let Some(name) = name
            && e.id.as_deref() != Some(name)
            && self.is_remote(e.id.as_deref().unwrap_or(name))
        {
            e.id = Some(name.to_owned());
        }
        if let Some(id) = e.id.as_deref().filter(|id| self.is_remote(id)) {
            let mut l = self.lock();
            if l.is_taken(id) {
                drop(l);
                let what = format!(
                    "two nodes of one response have the remote id {}: the second is sent without it",
                    quoted(id)
                );
                self.app
                    .logger
                    .error(&labelled(self.label.as_deref(), &what));
                e.id = None;
            } else {
                l.take(id);
            }
        }
        for n in e.nested_mut() {
            self.own(n, None);
        }
    }

    /// [`own`](Self::own) for the ops of a batch, in their order: an id is free again once an op took away the node that
    /// had it.
    pub(crate) fn own_ops(&self, ops: &mut [Op]) {
        let mut batch = Batch::default();
        for o in ops {
            match o {
                Op::Insert { parent, nodes, .. } => {
                    for n in nodes.iter_mut() {
                        self.own(n, None);
                        batch.place(n, None, Some(parent));
                    }
                }
                Op::Replace { id, node, .. } => {
                    let parent = batch.around.get(id).cloned().flatten();
                    self.lock().release(batch.remove([id.clone()]));
                    self.own(node, Some(id));
                    batch.place(node, Some(id), parent.as_deref());
                }
                Op::Root { node, .. } => {
                    let all: Vec<String> = batch.around.keys().cloned().collect();
                    self.lock().release(batch.remove(all));
                    if let Some(node) = node {
                        self.own(node, None);
                        batch.place(node, None, None);
                    }
                }
                Op::Remove { id, .. } => self.lock().release(batch.remove([id.clone()])),
                Op::Move { id, parent, .. } if batch.around.contains_key(id) => {
                    batch.put(id, Some(parent));
                }
                _ => {}
            }
        }
    }
}

/// Where the ids are that a batch puts in the page.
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
        for c in e.nested() {
            self.place(c, None, parent);
        }
    }

    /// Takes out `ids` and those inside them, and returns them all.
    fn remove(&mut self, ids: impl Into<Vec<String>>) -> Vec<String> {
        let mut left = ids.into();
        let mut gone = Vec::new();
        while let Some(id) = left.pop() {
            self.around.remove(&id);
            for c in self.inside.remove(&id).unwrap_or_default() {
                if self.around.get(&c).is_some_and(|p| p.as_ref() == Some(&id)) {
                    left.push(c);
                }
            }
            gone.push(id);
        }
        gone
    }
}
