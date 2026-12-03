//! Tree diffing (spec/diff.md): the ops that turn one rendering of a node into another.

use crate::action::Action;
use crate::node::{Element, Node, SectionRef};
use crate::ops::{Animate, Op, Position};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt;

/// Why [`diff`] couldn't compare two trees. These are programming errors, not ops.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum DiffError {
    /// `before` has no id, so no op can target it.
    MissingId,
    /// `after` has an id other than `before`'s.
    IdMismatch {
        /// `before`'s id.
        before: String,
        /// `after`'s id.
        after: String,
    },
    /// A tree contains a [`defer`](crate::defer)ed part, which has no rendering to compare.
    Deferred,
}

impl fmt::Display for DiffError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DiffError::MissingId => f.write_str("diff: `before` has no id"),
            DiffError::IdMismatch { before, after } => {
                write!(f, "diff: `after` has the id \"{after}\", not \"{before}\"")
            }
            DiffError::Deferred => f.write_str("diff: trees can't contain deferred parts"),
        }
    }
}

impl std::error::Error for DiffError {}

/// The ops that turn the rendering `before` into `after` (spec/diff.md): a few
/// targeted `update`, `insert`, `remove`, and `move` ops where a `replace` of the
/// whole node would do. Moves keep component-local UI state.
///
/// The caller vouches that `before` is what the client shows; when it might
/// not be (another event changed the section since), send a `replace`. Both
/// trees may contain section references, compared as opaque values.
///
/// ```
/// use viewdat::{diff, node};
/// let list = |qty| node("List").with_id("cart").with_child(node("Row").with_id("tee").with_prop("qty", qty));
/// let ops = diff(&list(1).into(), &list(2).into())?;
/// assert_eq!(ops.len(), 1); // one `update` of the row's `qty`
/// # Ok::<(), viewdat::DiffError>(())
/// ```
///
/// # Errors
/// [`DiffError`] when `before` has no id, when `after` has a different one, or
/// when either tree contains a deferred part.
pub fn diff(before: &Node, after: &Node) -> Result<Vec<Op>, DiffError> {
    let id = before.id().ok_or(DiffError::MissingId)?;
    if after.id().is_some_and(|a| a != id) {
        return Err(DiffError::IdMismatch {
            before: id.to_owned(),
            after: after.id().unwrap_or_default().to_owned(),
        });
    }
    // The root keeps its id, so a replace of it is addressable.
    let after: Cow<Node> = if after.id().is_some() {
        Cow::Borrowed(after)
    } else {
        let mut n = after.clone();
        match &mut n {
            Node::Element(e) => e.id = Some(id.to_owned()),
            Node::Section(s) => s.id = Some(id.to_owned()),
            Node::Defer(_) => {}
        }
        Cow::Owned(n)
    };
    let after: &Node = &after;

    let mut b_at: HashMap<&str, (Option<&str>, &str)> = HashMap::new();
    walk(before, None, "children", &mut |id, parent, slot| {
        b_at.insert(id, (parent, slot));
    })?;
    let mut a_at: HashMap<&str, (Option<&str>, &str)> = HashMap::new();
    walk(after, None, "children", &mut |id, parent, slot| {
        a_at.insert(id, (parent, slot));
    })?;
    // Moved ids' old and new parents (the root has no parent and is never moved).
    let (mut olds, mut news) = (Vec::new(), Vec::new());
    for (k, &now) in &a_at {
        if let Some(&was) = b_at.get(k)
            && was != now
            && let (Some(o), Some(n)) = (was.0, now.0)
        {
            olds.push(o);
            news.push(n);
        }
    }
    // The deepest id on both the before chain to the old parents' common ancestor and the after chain to the new ones'.
    let whole = (!olds.is_empty()).then(|| {
        let in_after: HashSet<&str> = common_chain(&news, &a_at).into_iter().collect();
        common_chain(&olds, &b_at)
            .into_iter()
            .rev()
            .find(|x| in_after.contains(x))
            .unwrap_or(id)
    });
    let mut ops = Vec::new();
    visit(before, after, whole, &mut ops);
    Ok(ops)
}

/// The ids from the root down to the deepest common ancestor of `ids`, by their places.
fn common_chain<'x>(
    ids: &[&'x str],
    at: &HashMap<&'x str, (Option<&'x str>, &'x str)>,
) -> Vec<&'x str> {
    let mut chain: Option<Vec<&str>> = None;
    for &x in ids {
        let mut path = vec![x];
        let mut cur = x;
        while let Some(&(Some(p), _)) = at.get(cur) {
            path.push(p);
            cur = p;
        }
        path.reverse();
        match &mut chain {
            None => chain = Some(path),
            Some(c) => {
                let k = c.iter().zip(&path).take_while(|(a, b)| a == b).count();
                c.truncate(k);
            }
        }
    }
    chain.unwrap_or_default()
}

/// Calls `f(id, parent, slot)` for every node with an id, fallbacks included (slot `"fallback"`): its place
/// (diff §2), the nearest ancestor with an id and the slot it is under there. `parent`/`slot` are `n`'s.
fn walk<'x>(
    n: &'x Node,
    parent: Option<&'x str>,
    slot: &'x str,
    f: &mut impl FnMut(&'x str, Option<&'x str>, &'x str),
) -> Result<(), DiffError> {
    match n {
        Node::Defer(_) => return Err(DiffError::Deferred),
        Node::Section(s) => {
            let id = s.id.as_deref();
            if let Some(id) = id {
                f(id, parent, slot);
            }
            if let Some(fb) = &s.fallback {
                let (p, sl) = id.map_or((parent, slot), |id| (Some(id), "fallback"));
                walk_element(fb, p, sl, f)?;
            }
        }
        Node::Element(e) => walk_element(e, parent, slot, f)?,
    }
    Ok(())
}

/// [`walk`] for an element that isn't wrapped in a [`Node`] (a section reference's fallback).
fn walk_element<'x>(
    e: &'x Element,
    parent: Option<&'x str>,
    slot: &'x str,
    f: &mut impl FnMut(&'x str, Option<&'x str>, &'x str),
) -> Result<(), DiffError> {
    let id = e.id.as_deref();
    if let Some(id) = id {
        f(id, parent, slot);
    }
    // A node's place is its nearest ancestor with an id and the slot of the branch it's in there (diff §2).
    let at = |s: &'x str| id.map_or((parent, slot), |id| (Some(id), s));
    for c in &e.children {
        let (p, s) = at("children");
        walk(c, p, s, f)?;
    }
    for (name, list) in &e.slots {
        for c in list {
            let (p, s) = at(name);
            walk(c, p, s, f)?;
        }
    }
    if let Some(fb) = &e.fallback {
        let (p, s) = at("fallback");
        walk(fb, p, s, f)?;
    }
    Ok(())
}

fn replace(id: &str, node: &Node, out: &mut Vec<Op>) {
    out.push(Op::Replace {
        id: id.to_owned(),
        node: node.clone(),
        animate: Animate::Off,
        if_exists: false,
    });
}

/// UTF-16 code unit order (the order of canonical JSON keys), which isn't `str` order for non-BMP characters.
fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `whole`: the node replaced whole (diff §2), if any.
fn visit<'x>(b: &'x Node, a: &'x Node, whole: Option<&str>, out: &mut Vec<Op>) {
    let id = b.id().unwrap_or_default();
    if whole.is_some_and(|w| b.id() == Some(w)) {
        replace(id, a, out);
        return;
    }
    let (Node::Element(be), Node::Element(ae)) = (b, a) else {
        if !node_eq(b, a) {
            replace(id, a, out);
        }
        return;
    };
    if be.type_ != ae.type_ || !opt_node_eq(&be.fallback, &ae.fallback) {
        if !elem_eq(be, ae) {
            replace(id, a, out);
        }
        return;
    }

    // The child lists to compare: children, then every slot in UTF-16 name order.
    let mut names: Vec<&str> = be
        .slots
        .iter()
        .chain(&ae.slots)
        .map(|(n, _)| n.as_ref())
        .collect();
    names.sort_unstable_by(|x, y| utf16_cmp(x, y));
    names.dedup();
    let list = |e: &'x Element, name: Option<&str>| -> &'x [Node] {
        match name {
            None => &e.children,
            Some(n) => e
                .slots
                .iter()
                .find(|(k, _)| k == n)
                .map_or(&[][..], |(_, l)| l),
        }
    };
    let lists: Vec<(Option<&str>, &[Node], &[Node])> = std::iter::once(None)
        .chain(names.iter().copied().map(Some))
        .map(|n| (n, list(be, n), list(ae, n)))
        .filter(|(_, bl, al)| !(bl.is_empty() && al.is_empty()))
        .collect();
    // A list is keyed when every node in it, in both trees, has an id.
    let keyed = |bl: &[Node], al: &[Node]| bl.iter().chain(al).all(|n| n.id().is_some());
    if lists
        .iter()
        .any(|(_, bl, al)| !keyed(bl, al) && !nodes_eq(bl, al))
    {
        replace(id, a, out);
        return;
    }

    update(id, be, ae, out);
    let mut pairs: Vec<(&Node, &Node)> = Vec::new();
    for (name, bl, al) in &lists {
        if keyed(bl, al) {
            diff_list(id, *name, bl, al, out, &mut pairs);
        }
    }
    for (b, a) in pairs {
        visit(b, a, whole, out);
    }
}

/// The one `update` for a node: changed props and handlers (sorted, `None` for removed) and `visible`.
fn update(id: &str, b: &Element, a: &Element, out: &mut Vec<Op>) {
    let mut props: Vec<(String, Option<Value>)> = Vec::new();
    for (k, v) in &a.props {
        if !b.prop(k).is_some_and(|bv| value_eq(bv, v)) {
            props.push((k.to_string(), Some(v.clone())));
        }
    }
    for (k, _) in &b.props {
        if a.prop(k).is_none() {
            props.push((k.to_string(), None));
        }
    }
    props.sort_unstable_by(|x, y| utf16_cmp(&x.0, &y.0));

    let mut on: Vec<(String, Option<Action>)> = Vec::new();
    for (k, v) in &a.on {
        if !b.on(k).is_some_and(|w| action_eq(v, w)) {
            on.push((k.to_string(), Some(v.clone())));
        }
    }
    for (k, _) in &b.on {
        if a.on(k).is_none() {
            on.push((k.to_string(), None));
        }
    }
    on.sort_unstable_by(|x, y| utf16_cmp(&x.0, &y.0));

    let visible = (!visible_eq(&b.visible, &a.visible))
        .then(|| a.visible.clone().unwrap_or(Value::Bool(true)));
    if !props.is_empty() || !on.is_empty() || visible.is_some() {
        out.push(Op::Update {
            id: id.to_owned(),
            props,
            on,
            visible,
            if_exists: false,
        });
    }
}

/// Diffs one keyed child list (spec/diff.md §4) and queues the nodes present in both lists for visiting.
fn diff_list<'x>(
    parent: &str,
    slot: Option<&str>,
    bl: &'x [Node],
    al: &'x [Node],
    out: &mut Vec<Op>,
    pairs: &mut Vec<(&'x Node, &'x Node)>,
) {
    let id = |n: &'x Node| n.id().unwrap_or_default();
    // Same ids in the same order: nothing to place.
    if bl.len() == al.len() && bl.iter().zip(al).all(|(b, a)| id(b) == id(a)) {
        pairs.extend(bl.iter().zip(al));
        return;
    }
    let slot = slot.map(str::to_owned);
    let in_a: HashSet<&str> = al.iter().map(id).collect();

    // Removals, then R: B without them, with each node's index in R.
    let mut r: Vec<&'x Node> = Vec::with_capacity(bl.len());
    let mut r_pos: HashMap<&str, usize> = HashMap::with_capacity(bl.len());
    for n in bl {
        if in_a.contains(id(n)) {
            r_pos.insert(id(n), r.len());
            r.push(n);
        } else {
            out.push(Op::Remove {
                id: id(n).to_owned(),
                animate: Animate::Off,
                if_exists: false,
            });
        }
    }

    // K: A's nodes that are in R, as (index in A, position in R).
    let k: Vec<(usize, usize)> = al
        .iter()
        .enumerate()
        .filter_map(|(i, n)| r_pos.get(id(n)).map(|&p| (i, p)))
        .collect();
    // A longest strictly increasing subsequence of the positions (the spec's procedure).
    let mut tails: Vec<usize> = Vec::new();
    let mut prev: Vec<Option<usize>> = vec![None; k.len()];
    for (i, &(_, p)) in k.iter().enumerate() {
        let j = tails.partition_point(|&t| k[t].1 < p);
        if j > 0 {
            prev[i] = Some(tails[j - 1]);
        }
        if j == tails.len() {
            tails.push(i);
        } else {
            tails[j] = i;
        }
    }
    // 0: new, 1: moved, 2: stays.
    let mut state = vec![0u8; al.len()];
    for &(i, _) in &k {
        state[i] = 1;
    }
    let mut cur = tails.last().copied();
    while let Some(i) = cur {
        state[k[i].0] = 2;
        cur = prev[i];
    }

    // Placement walk.
    let at = |i: usize| match i {
        0 => Position::Start,
        _ => Position::After(id(&al[i - 1]).to_owned()),
    };
    let mut i = 0;
    while i < al.len() {
        match state[i] {
            0 => {
                let start = i;
                while i < al.len() && state[i] == 0 {
                    i += 1;
                }
                out.push(Op::Insert {
                    parent: parent.to_owned(),
                    nodes: al[start..i].to_vec(),
                    slot: slot.clone(),
                    at: Some(at(start)),
                    animate: Animate::Off,
                });
                continue;
            }
            1 => out.push(Op::Move {
                id: id(&al[i]).to_owned(),
                parent: parent.to_owned(),
                slot: slot.clone(),
                at: Some(at(i)),
                animate: Animate::Off,
                if_exists: false,
            }),
            _ => {}
        }
        i += 1;
    }

    for a in al {
        if let Some(&p) = r_pos.get(id(a)) {
            pairs.push((r[p], a));
        }
    }
}

// ── Equality: canonical-encoding equality without encoding ──────────────────
// Prop and handler order, empty `props`/`children`/`slots`/`on`, and a default `visible` don't matter.

/// Actions compare by their canonical encoding (spelled-out defaults, `sequence` steps and `apply` ops
/// included), as in every SDK. Source mode keeps section references in ops; an action that can't be
/// encoded is only equal to an identical one.
fn action_eq(a: &Action, b: &Action) -> bool {
    a == b || {
        let mut enc = crate::Encoder::new().source();
        matches!((enc.action(a), enc.action(b)), (Ok(Some(x)), Ok(Some(y))) if x == y)
    }
}

fn value_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        // Canonical JSON writes `1` and `1.0` alike.
        (Value::Number(x), Value::Number(y)) => x == y || x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(x, y)| value_eq(x, y))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|w| value_eq(v, w)))
        }
        _ => a == b,
    }
}

fn visible_eq(a: &Option<Value>, b: &Option<Value>) -> bool {
    let t = Value::Bool(true);
    value_eq(a.as_ref().unwrap_or(&t), b.as_ref().unwrap_or(&t))
}

fn nodes_eq(a: &[Node], b: &[Node]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(a, b)| node_eq(a, b))
}

fn opt_node_eq(a: &Option<Box<Node>>, b: &Option<Box<Node>>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => node_eq(a, b),
        _ => false,
    }
}

fn node_eq(a: &Node, b: &Node) -> bool {
    match (a, b) {
        (Node::Element(a), Node::Element(b)) => elem_eq(a, b),
        (Node::Section(a), Node::Section(b)) => section_eq(a, b),
        _ => false,
    }
}

fn section_eq(a: &SectionRef, b: &SectionRef) -> bool {
    let params = |s: &SectionRef| s.params.as_ref().filter(|p| !p.is_empty()).cloned();
    a.section == b.section
        && a.id == b.id
        && match (params(a), params(b)) {
            (None, None) => true,
            (Some(x), Some(y)) => value_eq(&Value::Object(x), &Value::Object(y)),
            _ => false,
        }
        && match (&a.fallback, &b.fallback) {
            (None, None) => true,
            (Some(x), Some(y)) => elem_eq(x, y),
            _ => false,
        }
}

fn elem_eq(a: &Element, b: &Element) -> bool {
    a.type_ == b.type_
        && a.id == b.id
        && visible_eq(&a.visible, &b.visible)
        && opt_node_eq(&a.fallback, &b.fallback)
        && nodes_eq(&a.children, &b.children)
        && pairs_eq(&a.props, &b.props, value_eq)
        && pairs_eq(&a.on, &b.on, action_eq)
        && slots_eq(&a.slots, &b.slots)
}

fn slots_eq(a: &[(crate::Str, Vec<Node>)], b: &[(crate::Str, Vec<Node>)]) -> bool {
    let sub = |x: &[(crate::Str, Vec<Node>)], y: &[(crate::Str, Vec<Node>)]| {
        x.iter().all(|(k, l)| {
            let other = y.iter().find(|(k2, _)| k == k2).map_or(&[][..], |(_, l)| l);
            nodes_eq(l, other)
        })
    };
    sub(a, b) && sub(b, a)
}

/// Name-keyed lists are equal regardless of order.
fn pairs_eq<T>(a: &[(crate::Str, T)], b: &[(crate::Str, T)], eq: impl Fn(&T, &T) -> bool) -> bool {
    let sub = |x: &[(crate::Str, T)], y: &[(crate::Str, T)]| {
        x.iter()
            .all(|(k, v)| y.iter().any(|(k2, v2)| k == k2 && eq(v, v2)))
    };
    a.len() == b.len() && sub(a, b)
}
