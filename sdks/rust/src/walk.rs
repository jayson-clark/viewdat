//! Walking source trees. What a section reference or a defer in one renders isn't there yet, so neither is entered.

use crate::node::{Element, Node};
use crate::ops::Op;
use std::slice;

impl Element {
    /// The nodes directly in it: its children, then those in its slots, then its fallback.
    pub(crate) fn nested(&self) -> impl Iterator<Item = &Node> {
        let slots = self.slots.iter().flat_map(|(_, list)| list);
        let fallback = self.fallback.as_deref();
        self.children.iter().chain(slots).chain(fallback)
    }

    pub(crate) fn nested_mut(&mut self) -> impl Iterator<Item = &mut Node> {
        let slots = self.slots.iter_mut().flat_map(|(_, list)| list);
        let fallback = self.fallback.as_deref_mut();
        self.children.iter_mut().chain(slots).chain(fallback)
    }

    /// Whether there is something in it to expand: a section reference or a defer.
    pub(crate) fn has_refs(&self) -> bool {
        self.nested().any(Node::has_refs)
    }
}

impl Node {
    /// Whether there is something to expand: a section reference or a defer, itself or in it.
    pub(crate) fn has_refs(&self) -> bool {
        match self {
            Node::Section(_) | Node::Defer(_) => true,
            Node::Element(e) => e.has_refs(),
        }
    }

    /// Calls `f` with the node, then with each one in it, a node before those in it.
    pub(crate) fn walk<'a>(&'a self, f: &mut impl FnMut(&'a Node)) {
        f(self);
        if let Node::Element(e) = self {
            for n in e.nested() {
                n.walk(f);
            }
        }
    }

    /// Its id, to set. A defer always has its own.
    pub(crate) fn id_mut(&mut self) -> Option<&mut Option<String>> {
        match self {
            Node::Element(e) => Some(&mut e.id),
            Node::Section(r) => Some(&mut r.id),
            Node::Defer(_) => None,
        }
    }
}

impl Op {
    /// The nodes it puts in the page.
    pub(crate) fn nodes(&self) -> &[Node] {
        match self {
            Op::Replace { node, .. }
            | Op::Root {
                node: Some(node), ..
            } => slice::from_ref(node),
            Op::Insert { nodes, .. } => nodes,
            _ => &[],
        }
    }

    pub(crate) fn nodes_mut(&mut self) -> &mut [Node] {
        match self {
            Op::Replace { node, .. }
            | Op::Root {
                node: Some(node), ..
            } => slice::from_mut(node),
            Op::Insert { nodes, .. } => nodes,
            _ => &mut [],
        }
    }
}
