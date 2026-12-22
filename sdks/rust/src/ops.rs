//! Op builders (protocol §6). Nodes may be section references; the SDK
//! expands them before sending.
//!
//! ```
//! use viewdat::{ops, node, Position};
//! let batch = viewdat::ops![
//!     ops::remove("item-A").if_exists().animate(true),
//!     ops::insert("feed", [node("Post").with_id("p9")]).at(Position::Start),
//!     ops::replace(node("Text").with_id("total").with_prop("text", "$8")),
//! ];
//! ```
//!
//! An action converts to the op that runs it on the client, so a batch can hold actions
//! (`ops![ops::remove("item-A"), viewdat::refresh()]`): any but a server action, which fails to
//! encode with `invalid_output` (protocol §6.9).
//!
//! Ops with options have a builder type per kind ([`ReplaceOp`], [`InsertOp`],
//! [`UpdateOp`], [`RemoveOp`], [`MoveOp`], [`RootOp`]),
//! each with only the methods valid for it, and each converting `Into<Op>`.
//! Because the types differ, build a mixed batch with the [`ops!`](crate::ops!)
//! macro (or `.into()` each element). Misuse doesn't compile:
//!
//! ```compile_fail
//! use viewdat::ops;
//! let _ = ops::remove("x").slot("children"); // `slot` is for insert and move
//! ```

use crate::action::Action;
use crate::node::Node;
use crate::value::{IntoObject, Object, Prop};
use serde_json::Value;

/// One atomic change (protocol §6). Build one with the functions in this
/// module; the ones with options return a per-kind builder that converts
/// `Into<Op>`.
#[derive(Debug, Clone, PartialEq)]
#[must_use]
#[non_exhaustive]
pub enum Op {
    /// `replace`: swaps a node.
    #[non_exhaustive]
    Replace {
        /// The target node id.
        id: String,
        /// The new node.
        node: Node,
        /// Whether (and how) to animate.
        animate: Animate,
        /// Skip silently when the target is missing.
        if_exists: bool,
    },
    /// `insert`: adds nodes to a parent.
    #[non_exhaustive]
    Insert {
        /// The parent node id.
        parent: String,
        /// The nodes.
        nodes: Vec<Node>,
        /// The slot (default: children).
        slot: Option<String>,
        /// Where in the slot.
        at: Option<Position>,
        /// Whether (and how) to animate.
        animate: Animate,
    },
    /// `props`/`on` entries with `None` remove the prop or handler.
    #[non_exhaustive]
    Update {
        /// The target node id.
        id: String,
        /// Props to set (`None` removes).
        props: Vec<(String, Option<Value>)>,
        /// Handlers to set (`None` removes).
        on: Vec<(String, Option<Action>)>,
        /// New `visible`.
        visible: Option<Value>,
        /// Skip silently when the target is missing.
        if_exists: bool,
    },
    /// `remove`.
    #[non_exhaustive]
    Remove {
        /// The target node id.
        id: String,
        /// Whether (and how) to animate.
        animate: Animate,
        /// Skip silently when the target is missing.
        if_exists: bool,
    },
    /// `move`: moves a node to a parent.
    #[non_exhaustive]
    Move {
        /// The target node id.
        id: String,
        /// The parent node id.
        parent: String,
        /// The slot (default: children).
        slot: Option<String>,
        /// Where in the slot.
        at: Option<Position>,
        /// Whether (and how) to animate.
        animate: Animate,
        /// Skip silently when the target is missing.
        if_exists: bool,
    },
    /// `root` (protocol §6.13): sets the view's whole tree, or empties the view.
    #[non_exhaustive]
    Root {
        /// The new tree; `None` empties the view (written as `null`).
        node: Option<Node>,
        /// Whether (and how) to animate.
        animate: Animate,
    },
    /// `setState`.
    #[non_exhaustive]
    SetState {
        /// The keys and values.
        values: Object,
    },
    /// `meta`.
    #[non_exhaustive]
    Meta {
        /// The keys and values.
        values: Object,
    },
    /// `run`: runs an action.
    #[non_exhaustive]
    Run {
        /// The action.
        action: Action,
    },
    /// `subscribe`.
    #[non_exhaustive]
    Subscribe {
        /// The channel.
        channel: String,
    },
    /// `unsubscribe`.
    #[non_exhaustive]
    Unsubscribe {
        /// The channel.
        channel: String,
    },
    /// `theme` (protocol §6.12): sets the view's theme id.
    #[non_exhaustive]
    Theme {
        /// The theme id; `None` goes back to the client's default theme (written as `null`).
        theme: Option<String>,
    },
}

/// An animation hint (protocol §6.1.1).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
#[non_exhaustive]
pub enum Animate {
    /// Apply immediately (the default; omitted on the wire).
    #[default]
    Off,
    /// The platform's default transition (`true`).
    Default,
    /// A transition from the catalog's `transition` token group.
    Transition(String),
}

impl From<bool> for Animate {
    fn from(b: bool) -> Self {
        if b { Animate::Default } else { Animate::Off }
    }
}
impl From<&str> for Animate {
    fn from(s: &str) -> Self {
        Animate::Transition(s.to_owned())
    }
}
impl From<String> for Animate {
    fn from(s: String) -> Self {
        Animate::Transition(s)
    }
}

/// Where `insert`/`move` put nodes in the slot. Default `End`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum Position {
    /// At the start.
    Start,
    /// At the end (the default).
    End,
    /// Before this sibling.
    Before(String),
    /// After this sibling.
    After(String),
}

impl Position {
    /// Before the sibling with this id.
    pub fn before(id: impl Into<String>) -> Self {
        Position::Before(id.into())
    }
    /// After the sibling with this id.
    pub fn after(id: impl Into<String>) -> Self {
        Position::After(id.into())
    }
}

/// Replaces the node with the node's own id (sections own their ids).
///
/// # Panics
/// If the node (or section reference) has no id; use [`replace_with`] then.
pub fn replace(node: impl Into<Node>) -> ReplaceOp {
    let node = node.into();
    let id = node.id().map(str::to_owned).unwrap_or_else(|| {
        panic!("viewdat: ops::replace(node): the node has no id; use ops::replace_with(id, node)")
    });
    ReplaceOp {
        id,
        node,
        animate: Animate::Off,
        if_exists: false,
    }
}

/// Replaces the node with `id`.
pub fn replace_with(id: impl Into<String>, node: impl Into<Node>) -> ReplaceOp {
    ReplaceOp {
        id: id.into(),
        node: node.into(),
        animate: Animate::Off,
        if_exists: false,
    }
}

/// Inserts nodes into `parent` (default: the end of its children).
pub fn insert<N: Into<Node>>(
    parent: impl Into<String>,
    nodes: impl IntoIterator<Item = N>,
) -> InsertOp {
    InsertOp {
        parent: parent.into(),
        nodes: nodes.into_iter().map(Into::into).collect(),
        slot: None,
        at: None,
        animate: Animate::Off,
    }
}

/// `remove`: removes the node with this id.
pub fn remove(id: impl Into<String>) -> RemoveOp {
    RemoveOp {
        id: id.into(),
        animate: Animate::Off,
        if_exists: false,
    }
}

/// Moves node `id` into `parent` (`move` is a Rust keyword).
pub fn move_to(id: impl Into<String>, parent: impl Into<String>) -> MoveOp {
    MoveOp {
        id: id.into(),
        parent: parent.into(),
        slot: None,
        at: None,
        animate: Animate::Off,
        if_exists: false,
    }
}

/// Shallow-merges into a node: `ops::update("b").prop("label", "Saved").remove_on("press")`.
pub fn update(id: impl Into<String>) -> UpdateOp {
    UpdateOp {
        id: id.into(),
        props: Vec::new(),
        on: Vec::new(),
        visible: None,
        if_exists: false,
    }
}

/// `root`: sets the view's whole tree to `node` (protocol §6.13). It fills an empty view
/// ([`Document::empty`](crate::Document::empty)) and frees every id of the old tree.
pub fn root(node: impl Into<Node>) -> RootOp {
    RootOp {
        node: Some(node.into()),
        animate: Animate::Off,
    }
}

/// `root` with `null`: empties the view (protocol §2.1). It keeps its state, channels, and meta.
pub fn empty_root() -> RootOp {
    RootOp {
        node: None,
        animate: Animate::Off,
    }
}

/// Shallow-merges into state; `null` deletes a key.
pub fn set_state(values: impl IntoObject) -> Op {
    Op::SetState {
        values: values.into_object(),
    }
}

/// The answer to a form's send (interactivity guide: Forms): one `setState` that sets the error key
/// `<form>.error.<field>` of every field given an [`error`](FormErrors::error) and clears (`null`) the
/// error key of every other field in `fields`, so errors from an earlier attempt never linger.
///
/// ```
/// use viewdat::ops;
/// let op: ops::Op = ops::form_errors("signup", ["email", "password"]).error("email", "That email is taken.").into();
/// ```
pub fn form_errors<S: AsRef<str>>(form: &str, fields: impl IntoIterator<Item = S>) -> FormErrors {
    let mut values = Object::new();
    for f in fields {
        values.insert(format!("{form}.error.{}", f.as_ref()), Value::Null);
    }
    FormErrors {
        form: form.to_owned(),
        values,
    }
}

/// `form_errors` builder ([`form_errors`]).
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct FormErrors {
    form: String,
    values: Object,
}

impl FormErrors {
    /// Sets one field's error message (a field not in `fields` is set too).
    pub fn error(mut self, field: &str, message: impl Into<String>) -> Self {
        self.values.insert(
            format!("{}.error.{field}", self.form),
            Value::String(message.into()),
        );
        self
    }
}

impl From<FormErrors> for Op {
    fn from(f: FormErrors) -> Op {
        Op::SetState { values: f.values }
    }
}

/// Shallow-merges into `document.meta`.
pub fn meta(values: impl IntoObject) -> Op {
    Op::Meta {
        values: values.into_object(),
    }
}

/// `subscribe`: the client subscribes to a channel.
pub fn subscribe(channel: impl Into<String>) -> Op {
    Op::Subscribe {
        channel: channel.into(),
    }
}

/// `unsubscribe`: the client leaves a channel.
pub fn unsubscribe(channel: impl Into<String>) -> Op {
    Op::Unsubscribe {
        channel: channel.into(),
    }
}

/// `theme`: the view uses the server theme `theme` ([`App::themes`](crate::App::themes)). The id is 1 to
/// 128 characters from `A-Za-z0-9._@-`. It can't be taken back, so it is not allowed in `optimistic`.
pub fn theme(theme: impl Into<String>) -> Op {
    Op::Theme {
        theme: Some(theme.into()),
    }
}

/// `theme` with `null`: the view goes back to the client's default theme.
pub fn reset_theme() -> Op {
    Op::Theme { theme: None }
}

/// `run`: the client runs the action (protocol §6.9).
impl<A: Into<Action>> From<A> for Op {
    fn from(action: A) -> Op {
        Op::Run {
            action: action.into(),
        }
    }
}

impl Op {
    /// The op's name on the wire.
    pub fn name(&self) -> &'static str {
        match self {
            Op::Replace { .. } => "replace",
            Op::Insert { .. } => "insert",
            Op::Update { .. } => "update",
            Op::Remove { .. } => "remove",
            Op::Move { .. } => "move",
            Op::Root { .. } => "root",
            Op::SetState { .. } => "setState",
            Op::Meta { .. } => "meta",
            Op::Run { .. } => "run",
            Op::Subscribe { .. } => "subscribe",
            Op::Unsubscribe { .. } => "unsubscribe",
            Op::Theme { .. } => "theme",
        }
    }

    /// Whether a `server` action's `optimistic` may hold it (protocol §7.3.2).
    pub(crate) fn allowed_in_optimistic(&self) -> bool {
        matches!(
            self,
            Op::Replace { .. }
                | Op::Root { .. }
                | Op::Update { .. }
                | Op::Insert { .. }
                | Op::Remove { .. }
                | Op::Move { .. }
                | Op::SetState { .. }
        )
    }
}

/// A batch of ops of mixed kinds: `ops![ops::remove("a"), ops::set_state(..)]`
/// converts each element `Into<Op>` and builds the `Vec<Op>`.
#[macro_export]
macro_rules! ops {
    ($($op:expr),* $(,)?) => {
        ::std::vec![$($crate::Op::from($op)),*]
    };
}

/// `replace` builder ([`replace`], [`replace_with`]).
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct ReplaceOp {
    id: String,
    node: Node,
    animate: Animate,
    if_exists: bool,
}

impl ReplaceOp {
    /// Skips the op instead of failing the batch if its target is gone (protocol §6.1.2).
    pub fn if_exists(mut self) -> Self {
        self.if_exists = true;
        self
    }

    /// `true` (platform default), `false`, or a transition name (protocol §6.1.1).
    pub fn animate(mut self, a: impl Into<Animate>) -> Self {
        self.animate = a.into();
        self
    }
}

impl From<ReplaceOp> for Op {
    fn from(o: ReplaceOp) -> Op {
        Op::Replace {
            id: o.id,
            node: o.node,
            animate: o.animate,
            if_exists: o.if_exists,
        }
    }
}

/// `insert` builder ([`insert`]).
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct InsertOp {
    parent: String,
    nodes: Vec<Node>,
    slot: Option<String>,
    at: Option<Position>,
    animate: Animate,
}

impl InsertOp {
    /// The slot to insert into (default `children`).
    pub fn slot(mut self, name: impl Into<String>) -> Self {
        self.slot = Some(name.into());
        self
    }

    /// The position in the slot (default `End`).
    pub fn at(mut self, p: Position) -> Self {
        self.at = Some(p);
        self
    }

    /// `true` (platform default), `false`, or a transition name (protocol §6.1.1).
    pub fn animate(mut self, a: impl Into<Animate>) -> Self {
        self.animate = a.into();
        self
    }
}

impl From<InsertOp> for Op {
    fn from(o: InsertOp) -> Op {
        Op::Insert {
            parent: o.parent,
            nodes: o.nodes,
            slot: o.slot,
            at: o.at,
            animate: o.animate,
        }
    }
}

/// `update` builder ([`update`]).
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct UpdateOp {
    id: String,
    props: Vec<(String, Option<Value>)>,
    on: Vec<(String, Option<Action>)>,
    visible: Option<Value>,
    if_exists: bool,
}

impl UpdateOp {
    /// Skips the op instead of failing the batch if its target is gone (protocol §6.1.2).
    pub fn if_exists(mut self) -> Self {
        self.if_exists = true;
        self
    }

    /// Sets a prop.
    pub fn prop(mut self, name: impl Into<String>, value: impl Into<Value>) -> Self {
        set_entry(&mut self.props, name.into(), Some(value.into()));
        self
    }

    /// Removes a prop (`null` on the wire).
    pub fn remove_prop(mut self, name: impl Into<String>) -> Self {
        set_entry(&mut self.props, name.into(), None);
        self
    }

    /// Sets an event handler.
    pub fn on(mut self, event: impl Into<String>, action: impl Into<Action>) -> Self {
        set_entry(&mut self.on, event.into(), Some(action.into()));
        self
    }

    /// Removes an event handler (`null` on the wire).
    pub fn remove_on(mut self, event: impl Into<String>) -> Self {
        set_entry(&mut self.on, event.into(), None);
        self
    }

    /// Replaces `visible`.
    pub fn visible(mut self, v: impl Into<Prop<bool>>) -> Self {
        self.visible = Some(v.into().into_value());
        self
    }
}

impl From<UpdateOp> for Op {
    fn from(o: UpdateOp) -> Op {
        Op::Update {
            id: o.id,
            props: o.props,
            on: o.on,
            visible: o.visible,
            if_exists: o.if_exists,
        }
    }
}

/// `remove` builder ([`remove`]).
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct RemoveOp {
    id: String,
    animate: Animate,
    if_exists: bool,
}

impl RemoveOp {
    /// Skips the op instead of failing the batch if its target is gone (protocol §6.1.2).
    pub fn if_exists(mut self) -> Self {
        self.if_exists = true;
        self
    }

    /// `true` (platform default), `false`, or a transition name (protocol §6.1.1).
    pub fn animate(mut self, a: impl Into<Animate>) -> Self {
        self.animate = a.into();
        self
    }
}

impl From<RemoveOp> for Op {
    fn from(o: RemoveOp) -> Op {
        Op::Remove {
            id: o.id,
            animate: o.animate,
            if_exists: o.if_exists,
        }
    }
}

/// `move` builder ([`move_to`]).
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct MoveOp {
    id: String,
    parent: String,
    slot: Option<String>,
    at: Option<Position>,
    animate: Animate,
    if_exists: bool,
}

impl MoveOp {
    /// Skips the op instead of failing the batch if its target is gone (protocol §6.1.2).
    pub fn if_exists(mut self) -> Self {
        self.if_exists = true;
        self
    }

    /// The slot to move into (default `children`).
    pub fn slot(mut self, name: impl Into<String>) -> Self {
        self.slot = Some(name.into());
        self
    }

    /// The position in the slot (default `End`).
    pub fn at(mut self, p: Position) -> Self {
        self.at = Some(p);
        self
    }

    /// `true` (platform default), `false`, or a transition name (protocol §6.1.1).
    pub fn animate(mut self, a: impl Into<Animate>) -> Self {
        self.animate = a.into();
        self
    }
}

impl From<MoveOp> for Op {
    fn from(o: MoveOp) -> Op {
        Op::Move {
            id: o.id,
            parent: o.parent,
            slot: o.slot,
            at: o.at,
            animate: o.animate,
            if_exists: o.if_exists,
        }
    }
}

/// `root` builder ([`root`], [`empty_root`]).
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct RootOp {
    node: Option<Node>,
    animate: Animate,
}

impl RootOp {
    /// `true` (platform default), `false`, or a transition name (protocol §6.1.1).
    pub fn animate(mut self, a: impl Into<Animate>) -> Self {
        self.animate = a.into();
        self
    }
}

impl From<RootOp> for Op {
    fn from(o: RootOp) -> Op {
        Op::Root {
            node: o.node,
            animate: o.animate,
        }
    }
}

fn set_entry<T>(list: &mut Vec<(String, Option<T>)>, key: String, value: Option<T>) {
    if let Some(slot) = list.iter_mut().find(|(k, _)| *k == key) {
        slot.1 = value;
    } else {
        list.push((key, value));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn form_errors_sets_the_given_errors_and_clears_the_rest() {
        let op: Op = form_errors("signup", ["email", "password"])
            .error("email", "Taken.")
            .error("name", "Required.")
            .into();
        let Op::SetState { values } = op else {
            panic!("not setState")
        };
        assert_eq!(
            Value::Object(values),
            json!({ "signup.error.email": "Taken.", "signup.error.password": null, "signup.error.name": "Required." })
        );
        let Op::SetState { values } = form_errors("f", Vec::<String>::new()).into() else {
            panic!()
        };
        assert!(values.is_empty());
    }
}
