//! Nodes (protocol §3) and section references (sections §1).

use crate::action::Action;
use crate::value::Object;
use futures::future::BoxFuture;
use serde::Serialize;
use serde_json::Value;
use std::borrow::Cow;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// A string that is usually `'static` (component, prop, slot, and event names).
pub type Str = Cow<'static, str>;

/// A component node as built on the server. Its children, slots, and
/// fallback may be section references; the SDK expands them before sending.
///
/// Build one with a generated component (`Text::new("Hi")`) or untyped with
/// [`node`]: `node("Text").with_prop("text", "Hi")`.
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct Element {
    pub(crate) type_: Str,
    pub(crate) id: Option<String>,
    pub(crate) props: Vec<(Str, Value)>,
    pub(crate) children: Vec<Node>,
    pub(crate) slots: Vec<(Str, Vec<Node>)>,
    pub(crate) on: Vec<(Str, Action)>,
    pub(crate) visible: Option<Value>,
    pub(crate) fallback: Option<Box<Node>>,
    /// Where the node came from, in development and previews (protocol §3.3). Never set by an author.
    pub(crate) src: Option<Src>,
}

/// `$src` (protocol §3.3).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Src {
    pub(crate) section: String,
    pub(crate) reference: Option<String>,
    pub(crate) path: String,
}

/// An untyped node: `node("Text").with_id("t").with_prop("text", "Hi")`.
pub fn node(type_: impl Into<Str>) -> Element {
    Element::new(type_)
}

impl Element {
    /// A component of this type.
    pub fn new(type_: impl Into<Str>) -> Self {
        Element {
            type_: type_.into(),
            id: None,
            props: Vec::new(),
            children: Vec::new(),
            slots: Vec::new(),
            on: Vec::new(),
            visible: None,
            fallback: None,
            src: None,
        }
    }

    // ── Chainable builders ──────────────────────────────────────────────────

    /// The node id.
    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.set_id(id);
        self
    }

    /// Sets a prop. Values may be plain JSON, [`state`](crate::state) references, or [`literal`](crate::literal)s.
    pub fn with_prop(mut self, name: impl Into<Str>, value: impl Into<Value>) -> Self {
        self.set_prop(name, value.into());
        self
    }

    /// Appends a child to the default slot.
    pub fn with_child(mut self, node: impl Into<Node>) -> Self {
        self.push_child(node.into());
        self
    }

    /// Appends children to the default slot.
    pub fn with_children<N: Into<Node>>(mut self, nodes: impl IntoIterator<Item = N>) -> Self {
        self.children.extend(nodes.into_iter().map(Into::into));
        self
    }

    /// Appends a node to a named slot.
    pub fn with_slot(mut self, slot: impl Into<Str>, node: impl Into<Node>) -> Self {
        self.push_slot(slot, node.into());
        self
    }

    /// Appends nodes to a named slot.
    pub fn with_slot_nodes<N: Into<Node>>(
        mut self,
        slot: impl Into<Str>,
        nodes: impl IntoIterator<Item = N>,
    ) -> Self {
        let slot = slot.into();
        for n in nodes {
            self.push_slot(slot.clone(), n.into());
        }
        self
    }

    /// Maps a component event (`press`) to an action.
    pub fn with_on(mut self, event: impl Into<Str>, action: impl Into<Action>) -> Self {
        self.set_on(event, action.into());
        self
    }

    /// `true`, `false`, or a state reference (protocol §3).
    pub fn with_visible(mut self, visible: impl Into<crate::Prop<bool>>) -> Self {
        self.set_visible(visible.into().into_value());
        self
    }

    /// Rendered by clients that don't know this component (protocol §3.1).
    pub fn with_fallback(mut self, node: impl Into<Node>) -> Self {
        self.set_fallback(node.into());
        self
    }

    // ── In-place setters (for generated builders; hidden from the docs) ─────

    /// Sets the id.
    #[doc(hidden)]
    pub fn set_id(&mut self, id: impl Into<String>) {
        self.id = Some(id.into());
    }

    /// Sets a prop, replacing an earlier value for the same name.
    #[doc(hidden)]
    pub fn set_prop(&mut self, name: impl Into<Str>, value: impl Into<Value>) {
        let name = name.into();
        let value = value.into();
        if let Some(slot) = self.props.iter_mut().find(|(k, _)| *k == name) {
            slot.1 = value;
        } else {
            self.props.push((name, value));
        }
    }

    /// Appends a child.
    #[doc(hidden)]
    pub fn push_child(&mut self, node: impl Into<Node>) {
        self.children.push(node.into());
    }

    /// Appends a node to a slot.
    #[doc(hidden)]
    pub fn push_slot(&mut self, slot: impl Into<Str>, node: impl Into<Node>) {
        let slot = slot.into();
        let node = node.into();
        if let Some((_, list)) = self.slots.iter_mut().find(|(k, _)| *k == slot) {
            list.push(node);
        } else {
            self.slots.push((slot, vec![node]));
        }
    }

    /// Sets an event handler, replacing an earlier one for the same event.
    #[doc(hidden)]
    pub fn set_on(&mut self, event: impl Into<Str>, action: impl Into<Action>) {
        let event = event.into();
        let action = action.into();
        if let Some(slot) = self.on.iter_mut().find(|(k, _)| *k == event) {
            slot.1 = action;
        } else {
            self.on.push((event, action));
        }
    }

    /// Sets `visible` (a bool or a state reference).
    #[doc(hidden)]
    pub fn set_visible(&mut self, visible: impl Into<Value>) {
        self.visible = Some(visible.into());
    }

    /// Sets the fallback for clients without this component.
    #[doc(hidden)]
    pub fn set_fallback(&mut self, node: impl Into<Node>) {
        self.fallback = Some(Box::new(node.into()));
    }

    // ── Accessors ────────────────────────────────────────────────────────────

    /// The component type.
    pub fn type_name(&self) -> &str {
        &self.type_
    }
    /// The id, if any.
    pub fn id(&self) -> Option<&str> {
        self.id.as_deref()
    }
    /// A prop's value.
    pub fn prop(&self, name: &str) -> Option<&Value> {
        self.props.iter().find(|(k, _)| k == name).map(|(_, v)| v)
    }
    /// The children.
    pub fn children(&self) -> &[Node] {
        &self.children
    }
    /// A slot's nodes.
    pub fn slot(&self, name: &str) -> Option<&[Node]> {
        self.slots
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_slice())
    }
    /// An event's handler.
    pub fn on(&self, event: &str) -> Option<&Action> {
        self.on.iter().find(|(k, _)| k == event).map(|(_, v)| v)
    }
    /// The `visible` value (a bool or a state reference), if set.
    pub fn visible(&self) -> Option<&Value> {
        self.visible.as_ref()
    }
    /// The fallback, if any.
    pub fn fallback(&self) -> Option<&Node> {
        self.fallback.as_deref()
    }
}

/// A section reference (sections §1): a server-only placeholder that the SDK
/// expands by calling a registered section. Build one with [`section`].
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct SectionRef {
    pub(crate) section: String,
    pub(crate) params: Option<Object>,
    pub(crate) id: Option<String>,
    pub(crate) fallback: Option<Box<Element>>,
}

/// A section reference, usable anywhere a node goes:
/// `section("recommendedProducts", json!({ "limit": 6 })).with_id("recs")`.
///
/// `params` is any `Serialize` value that serializes to a JSON object (a struct, a map, `json!`),
/// or `()` for a section without params.
///
/// # Panics
/// If `params` doesn't serialize to a JSON object (or `()`).
pub fn section(name: impl Into<String>, params: impl Serialize) -> SectionRef {
    let params = match serde_json::to_value(params) {
        Ok(Value::Object(m)) => Some(m),
        Ok(Value::Null) => None,
        Ok(other) => panic!("viewdat: section params must be a JSON object, got {other}"),
        Err(e) => panic!("viewdat: section params could not be serialized: {e}"),
    };
    SectionRef {
        section: name.into(),
        params,
        id: None,
        fallback: None,
    }
}

impl SectionRef {
    /// Becomes the output's id if it has none, and is stamped on server actions in the output.
    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }
    /// A wire node used if expansion fails.
    pub fn with_fallback(mut self, node: impl Into<Element>) -> Self {
        self.fallback = Some(Box::new(node.into()));
        self
    }
    /// The section name.
    pub fn name(&self) -> &str {
        &self.section
    }
}

/// Anything that stands where a node goes in source output: a component
/// node, a section reference, or a deferred part.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum Node {
    /// A component.
    Element(Element),
    /// A section reference, expanded by the server.
    Section(SectionRef),
    /// A deferred part (streaming §1).
    Defer(Defer),
}

impl Node {
    /// The node's id (the reference's id; a defer's id).
    pub fn id(&self) -> Option<&str> {
        match self {
            Node::Element(e) => e.id.as_deref(),
            Node::Section(s) => s.id.as_deref(),
            Node::Defer(d) => Some(&d.id),
        }
    }
    /// The element, if this is one.
    pub fn as_element(&self) -> Option<&Element> {
        match self {
            Node::Element(e) => Some(e),
            Node::Section(_) | Node::Defer(_) => None,
        }
    }
}

// ── Deferred parts (streaming §1.3) ─────────────────────────────────────────

/// What a deferred render produces.
pub(crate) type DeferFuture = BoxFuture<'static, crate::Result<Node>>;

/// A deferred part of a view (streaming §1): a placeholder now, the
/// rendered node when its future completes. Build one with [`defer`].
///
/// Clients that accept NDJSON get the placeholder in the first line and a
/// `replace` when the future resolves; plain JSON clients get the rendered
/// node inline. In event responses and published batches the future is
/// awaited inline. The future is dropped (cancelled) when it times out or the
/// client goes away. It runs once: a cloned `Defer` shares it, and expanding
/// the clone after the original fails the part.
#[derive(Clone)]
#[must_use]
pub struct Defer {
    pub(crate) id: String,
    pub(crate) placeholder: Box<Node>,
    pub(crate) fallback: Option<Box<Node>>,
    pub(crate) timeout: Option<Duration>,
    pub(crate) render: Arc<Mutex<Option<DeferFuture>>>,
}

/// A deferred part: `placeholder` now, the node `render` resolves to later.
///
/// ```
/// use viewdat::{defer, node};
/// let recs = defer("recs", node("Skeleton"), async {
///     Ok(node("Text").with_prop("text", "Recommended for you"))
/// })
/// .with_fallback(node("Text").with_prop("text", "Recommendations are unavailable"));
/// # let _ = recs;
/// ```
///
/// The placeholder and the rendered node get `id` when they have none (a
/// rendered node with another id is given `id`, with a development warning).
///
/// # Panics
/// If the placeholder already has a different id (a programming
/// error, like `ops::replace` of a node without an id).
/// A render that fails or passes its timeout (the app's
/// [`defer_timeout`](crate::App::defer_timeout), default 30 s, or
/// `.timeout(...)` on the defer) is replaced by its fallback; without one its id stays
/// pending (NDJSON), or it fails like a section (plain JSON).
pub fn defer<F, N>(id: impl Into<String>, placeholder: impl Into<Node>, render: F) -> Defer
where
    F: Future<Output = crate::Result<N>> + Send + 'static,
    N: Into<Node>,
{
    let id = id.into();
    let placeholder = placeholder.into();
    let own = match &placeholder {
        Node::Element(e) => e.id.as_deref(),
        Node::Section(r) => r.id.as_deref(),
        // A deferred placeholder is an `invalid_output` error at expansion.
        Node::Defer(_) => None,
    };
    if let Some(own) = own.filter(|own| *own != id) {
        panic!(
            "viewdat: defer(\"{id}\"): the placeholder already has the id \"{own}\"; give it the defer's id or none"
        );
    }
    Defer {
        id,
        placeholder: Box::new(placeholder),
        fallback: None,
        timeout: None,
        render: Arc::new(Mutex::new(Some(Box::pin(async move {
            render.await.map(Into::into)
        })))),
    }
}

impl Defer {
    /// Replaces the part if its render fails or times out (it gets the defer's id).
    pub fn with_fallback(mut self, node: impl Into<Node>) -> Self {
        self.fallback = Some(Box::new(node.into()));
        self
    }
    /// This part's timeout, instead of the app's `defer_timeout`.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }
    /// The id.
    pub fn id(&self) -> &str {
        &self.id
    }
    /// The placeholder.
    pub fn placeholder(&self) -> &Node {
        &self.placeholder
    }
    /// Takes the render future (`None` if it was already taken).
    pub(crate) fn take_render(&self) -> Option<DeferFuture> {
        self.render.lock().unwrap_or_else(|e| e.into_inner()).take()
    }
}

impl std::fmt::Debug for Defer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Defer")
            .field("id", &self.id)
            .field("placeholder", &self.placeholder)
            .field("fallback", &self.fallback)
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

/// Two defers are equal when they share one render (a clone of each other).
impl PartialEq for Defer {
    fn eq(&self, other: &Defer) -> bool {
        Arc::ptr_eq(&self.render, &other.render)
    }
}

impl From<Defer> for Node {
    fn from(d: Defer) -> Node {
        Node::Defer(d)
    }
}

impl From<Element> for Node {
    fn from(e: Element) -> Node {
        Node::Element(e)
    }
}
impl From<SectionRef> for Node {
    fn from(s: SectionRef) -> Node {
        Node::Section(s)
    }
}

pub(crate) fn to_object(v: impl Serialize, what: &str) -> Object {
    match serde_json::to_value(v) {
        Ok(Value::Object(m)) => m,
        Ok(Value::Null) => Object::new(),
        Ok(other) => panic!("viewdat: {what} must be a JSON object, got {other}"),
        Err(e) => panic!("viewdat: {what} could not be serialized: {e}"),
    }
}

/// Whether a subtree contains any section reference or defer (so expansion can skip it).
pub(crate) fn has_refs(e: &Element) -> bool {
    let node_has = |n: &Node| match n {
        Node::Section(_) | Node::Defer(_) => true,
        Node::Element(e) => has_refs(e),
    };
    e.children.iter().any(node_has)
        || e.slots.iter().any(|(_, l)| l.iter().any(node_has))
        || e.fallback.as_deref().is_some_and(node_has)
}
