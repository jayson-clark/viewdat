//! Windowing helper for infinite lists (docs/guide/interactivity.md): the ops of one page load.

use crate::action::Action;
use crate::node::Node;
use crate::ops::{self, Op};

/// The ops that keep an infinite list bounded: append the page just loaded, swap
/// the oldest real page for its placeholder (`ifExists`, so a page that is
/// already gone is no error), and point the list's `endReached` at the next
/// page. Page ids are derived from the page number, so the server remembers
/// nothing: `node` and `placeholder(n)` both carry the id of page `n` (a placeholder without an id panics).
///
/// ```
/// use viewdat::{feed_window, node, server};
/// let page = |n: i64| node("Stack").with_id(format!("page-{n}"));
/// let placeholder = |n: i64| node("PagePlaceholder").with_id(format!("page-{n}")).with_prop("height", 1600);
/// let n = 7;
/// let ops = feed_window("feed", n, page(n), 5, placeholder)
///     .next(Some(server("feed.more").arg("page", n + 1)))
///     .ops();
/// // insert page 7, replace the placeholder of page 2, update the list's `endReached`
/// assert_eq!(ops.len(), 3);
/// ```
pub fn feed_window<N: Into<Node>, P: Into<Node>>(
    list: impl Into<String>,
    page: i64,
    node: N,
    max_pages: i64,
    placeholder: impl FnOnce(i64) -> P,
) -> Window {
    let old = page - max_pages;
    Window {
        list: list.into(),
        node: node.into(),
        placeholder: (old >= 0).then(|| placeholder(old).into()),
        next: None,
    }
}

/// The ops of one page load; build it with [`feed_window`].
#[derive(Debug, Clone)]
#[must_use]
pub struct Window {
    list: String,
    node: Node,
    placeholder: Option<Node>,
    next: Option<Action>,
}

impl Window {
    /// The list's next `endReached` action (it loads page `page + 1`). `None`: there are no more pages, and the handler is removed.
    pub fn next<A: Into<Action>>(mut self, next: Option<A>) -> Self {
        self.next = next.map(Into::into);
        self
    }
    /// The ops: insert the page, replace the placeholder (once the window is full), update the list's handler.
    pub fn ops(self) -> Vec<Op> {
        let mut out: Vec<Op> = vec![ops::insert(self.list.as_str(), [self.node]).into()];
        if let Some(p) = self.placeholder {
            out.push(ops::replace(p).if_exists().into());
        }
        let update = ops::update(self.list);
        out.push(
            match self.next {
                Some(a) => update.on("endReached", a),
                None => update.remove_on("endReached"),
            }
            .into(),
        );
        out
    }
}

impl From<Window> for Vec<Op> {
    fn from(w: Window) -> Vec<Op> {
        w.ops()
    }
}
