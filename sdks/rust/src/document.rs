//! Source documents (protocol §2), before expansion and encoding.

use crate::node::Node;
use crate::value::{IntoObject, Object};
use serde_json::Value;

/// A view's document as a handler returns it. `path` defaults to the
/// request path and `viewdat` to the protocol version. A document made with
/// [`Document::empty`] has no tree (`root: null`, protocol §2.1).
///
/// ```
/// use viewdat::{Document, node, state};
/// let doc = Document::new(node("Stack").with_child(node("TextField").with_prop("value", state("promo"))))
///     .with_state("promo", "")
///     .with_meta("title", "Cart");
/// ```
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct Document {
    pub(crate) viewdat: Option<String>,
    pub(crate) path: Option<String>,
    pub(crate) root: Option<Node>,
    pub(crate) state: Object,
    pub(crate) channels: Vec<String>,
    pub(crate) meta: Object,
    pub(crate) theme: Option<String>,
    pub(crate) refresh_on_focus: bool,
    pub(crate) offline: bool,
    pub(crate) offline_first: bool,
}

impl Document {
    /// A document with this root.
    pub fn new(root: impl Into<Node>) -> Self {
        Self::with_root(Some(root.into()))
    }

    /// An empty document (`root: null`, protocol §2.1): it renders nothing, but has its state,
    /// channels, meta, theme, and options like any document, and a `root` op
    /// ([`ops::root`](crate::ops::root)) fills it. With nothing else set, it is answered
    /// `204 No Content` (http.md §3.2).
    ///
    /// ```
    /// use viewdat::Document;
    /// let doc = Document::empty().with_channel("announcements/site-42");
    /// assert!(doc.root().is_none());
    /// ```
    pub fn empty() -> Self {
        Self::with_root(None)
    }

    fn with_root(root: Option<Node>) -> Self {
        Document {
            viewdat: None,
            path: None,
            root,
            state: Object::new(),
            channels: Vec::new(),
            meta: Object::new(),
            theme: None,
            refresh_on_focus: false,
            offline: false,
            offline_first: false,
        }
    }

    /// Sets one initial state key (plain JSON: no references, protocol §2).
    pub fn with_state(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        self.state.insert(key.into(), value.into());
        self
    }

    /// Merges initial state from an object.
    pub fn with_state_map(mut self, values: impl IntoObject) -> Self {
        self.state.extend(values.into_object());
        self
    }

    /// Sets one `meta` key (title, analytics screen name, ...).
    pub fn with_meta(mut self, key: impl Into<String>, value: impl Into<Value>) -> Self {
        self.meta.insert(key.into(), value.into());
        self
    }

    /// Several meta entries at once.
    pub fn with_meta_map(mut self, values: impl IntoObject) -> Self {
        self.meta.extend(values.into_object());
        self
    }

    /// A channel to subscribe to while the view is mounted (streaming).
    pub fn with_channel(mut self, channel: impl Into<String>) -> Self {
        self.channels.push(channel.into());
        self
    }

    /// The id of the server theme the view uses (protocol §15): 1 to 128 characters from
    /// `A-Za-z0-9._@-`. Serve it with [`App::themes`](crate::App::themes).
    pub fn with_theme(mut self, id: impl Into<String>) -> Self {
        self.theme = Some(id.into());
        self
    }

    /// `options.refreshOnFocus`.
    pub fn with_refresh_on_focus(mut self) -> Self {
        self.refresh_on_focus = true;
        self
    }

    /// `options.offline`.
    pub fn with_offline(mut self) -> Self {
        self.offline = true;
        self
    }

    /// `options.offline: "first"`: kept for offline use, and the client opens the saved copy at once, online too,
    /// then revalidates it (protocol §10).
    pub fn with_offline_first(mut self) -> Self {
        self.offline = true;
        self.offline_first = true;
        self
    }

    /// Canonical path; default: the request path (with its query string).
    pub fn with_path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    /// The root node; `None` for an empty document.
    pub fn root(&self) -> Option<&Node> {
        self.root.as_ref()
    }
    /// The path, if set.
    pub fn path(&self) -> Option<&str> {
        self.path.as_deref()
    }
    /// The initial state.
    pub fn state(&self) -> &Object {
        &self.state
    }
    /// The meta entries.
    pub fn meta(&self) -> &Object {
        &self.meta
    }
    /// The theme id, if set.
    pub fn theme(&self) -> Option<&str> {
        self.theme.as_deref()
    }
    /// The channels the view subscribes to.
    pub fn channels(&self) -> &[String] {
        &self.channels
    }
    /// Whether the client refreshes the view when it regains focus.
    pub fn refresh_on_focus(&self) -> bool {
        self.refresh_on_focus
    }
    /// Whether the view may be kept for offline use.
    pub fn offline(&self) -> bool {
        self.offline
    }
    /// Whether the client opens the saved copy first (`options.offline: "first"`).
    pub fn offline_first(&self) -> bool {
        self.offline_first
    }
}
