//! Actions (protocol §7) and their builders.

use crate::node::{Str, to_object};
use crate::ops::Op;
use crate::value::{IntoObject, Object, Prop};
use serde::Serialize;
use serde_json::Value;

/// An action: what a component event or a `run` op does on the client.
///
/// Built-ins are built with [`server`], [`navigate`], [`back`], [`open_url`],
/// [`set_state`], [`toggle_state`], [`apply`], [`sequence`], and [`refresh`];
/// app actions with [`action`] or the generated typed builders.
///
/// Each kind with options has its own builder type ([`ServerAction`],
/// [`NavigateAction`], [`RefreshAction`], [`AppAction`]) that exposes only the
/// methods valid for that kind, and converts `Into<Action>`; everything that
/// takes an action accepts any of them. Misuse doesn't compile:
///
/// ```compile_fail
/// use viewdat::navigate;
/// let _ = navigate("/home").pending("busy"); // `pending` is a server-action option
/// ```
///
/// ```compile_fail
/// use viewdat::server;
/// let _ = server("save").presentation(viewdat::Presentation::Sheet); // navigate-only
/// ```
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct Action {
    pub(crate) kind: ActionKind,
    pub(crate) once: bool,
}

#[derive(Debug, Clone, PartialEq)]
/// What an action does (protocol §7), one variant per `do`.
#[non_exhaustive]
pub enum ActionKind {
    /// `server`: send an event.
    Server(Box<ServerAction>),
    /// `navigate`.
    #[non_exhaustive]
    Navigate {
        /// The target path (or a state reference).
        to: Value,
        /// Replace the current view instead of pushing.
        replace: Option<Value>,
        /// How to present it.
        presentation: Option<Presentation>,
    },
    /// `back`.
    Back,
    /// `openUrl`.
    #[non_exhaustive]
    OpenUrl {
        /// The URL (or a state reference).
        url: Value,
    },
    /// `setState`.
    #[non_exhaustive]
    SetState {
        /// The state keys and values.
        values: Object,
    },
    /// `toggleState`.
    #[non_exhaustive]
    ToggleState {
        /// The state key.
        key: String,
    },
    /// `apply`: ops applied locally.
    #[non_exhaustive]
    Apply {
        /// The ops.
        ops: Vec<Op>,
    },
    /// `sequence`: actions in order.
    #[non_exhaustive]
    Sequence {
        /// The actions.
        actions: Vec<Action>,
    },
    /// `refresh`.
    #[non_exhaustive]
    Refresh {
        /// State keys kept across the refresh.
        keep: Vec<String>,
        /// Refresh at a random time within this many ms.
        within: Option<u64>,
    },
    /// A namespaced app action (`toast.show`) and its params.
    #[non_exhaustive]
    App {
        /// The action name.
        name: String,
        /// Its params, in order.
        params: Vec<(Str, Value)>,
    },
}

/// `{ do: "server", ... }` (protocol §7.3), and its builder: [`server`] returns one.
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct ServerAction {
    /// The event name.
    pub event: String,
    /// Literal args.
    pub args: Option<Object>,
    /// Which state keys to send.
    pub send: Option<SendKeys>,
    /// A state key that is true while the request is in flight.
    pub pending: Option<String>,
    /// Concurrency among dispatches.
    pub concurrency: Option<Concurrency>,
    /// The concurrency scope.
    pub concurrency_key: Option<String>,
    /// Debounce, in ms.
    pub debounce: Option<serde_json::Number>,
    /// The enclosing section reference id (stamped by expansion).
    pub section_id: Option<String>,
    /// What to run on failure.
    pub on_error: Option<Box<Action>>,
    /// Ops applied locally on dispatch and rolled back if the request fails (protocol §7.3.2): `replace`,
    /// `update`, `insert`, `remove`, `move`, and `setState` only; the encoder rejects any other kind.
    pub optimistic: Vec<Op>,
    /// Source-only (never on the wire): the encoder sends `args` sealed, as `sealed` (protocol §7.3.1).
    pub seal: bool,
    /// A `sealed` made elsewhere (by a remote section's platform, sections §8.2): sent as it is, unopened,
    /// in place of `args`.
    pub sealed: Option<String>,
    /// Builder-only: moved into [`Action`] on conversion (always false inside one).
    pub(crate) once: bool,
}

/// `{ do: "navigate", ... }` builder: [`navigate`] returns one.
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct NavigateAction {
    to: Value,
    replace: Option<Value>,
    presentation: Option<Presentation>,
    once: bool,
}

/// `{ do: "refresh", ... }` builder: [`refresh`] returns one.
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct RefreshAction {
    keep: Vec<String>,
    within: Option<u64>,
    once: bool,
}

/// A namespaced app action (`toast.show`) builder: [`action`] returns one, and
/// generated typed builders wrap one.
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct AppAction {
    name: String,
    params: Vec<(Str, Value)>,
    once: bool,
}

/// Which state keys a server action sends (default: none).
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum SendKeys {
    /// Send no state keys.
    None,
    /// Send every state key.
    All,
    /// Send these state keys.
    Keys(Vec<String>),
}

/// Concurrency among dispatches in the same scope (protocol §7.3). Default `Queue`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum Concurrency {
    /// Run after the previous dispatch finishes (the default).
    Queue,
    /// Cancel the previous dispatch; run this one.
    Latest,
    /// Ignore this dispatch while one is in flight.
    Drop,
    /// Run alongside the others.
    Parallel,
}

impl Concurrency {
    /// The wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Concurrency::Queue => "queue",
            Concurrency::Latest => "latest",
            Concurrency::Drop => "drop",
            Concurrency::Parallel => "parallel",
        }
    }
    pub(crate) fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "queue" => Concurrency::Queue,
            "latest" => Concurrency::Latest,
            "drop" => Concurrency::Drop,
            "parallel" => Concurrency::Parallel,
            _ => return None,
        })
    }
}

/// How `navigate` presents the view (protocol §7.2). Default `Push`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum Presentation {
    /// Push onto the stack (the default).
    Push,
    /// Present as a modal.
    Modal,
    /// Present as a sheet.
    Sheet,
}

impl Presentation {
    /// The wire value.
    pub fn as_str(self) -> &'static str {
        match self {
            Presentation::Push => "push",
            Presentation::Modal => "modal",
            Presentation::Sheet => "sheet",
        }
    }
    pub(crate) fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "push" => Presentation::Push,
            "modal" => Presentation::Modal,
            "sheet" => Presentation::Sheet,
            _ => return None,
        })
    }
}

/// The names of the built-in actions (protocol §7.2).
pub(crate) const BUILTIN_ACTIONS: [&str; 9] = [
    "navigate",
    "back",
    "openUrl",
    "setState",
    "toggleState",
    "apply",
    "sequence",
    "refresh",
    "server",
];

fn new(kind: ActionKind) -> Action {
    Action { kind, once: false }
}

/// A server event: `server("cart.remove").args(json!({ "sku": "A" })).pending("removing-A")`.
pub fn server(event: impl Into<String>) -> ServerAction {
    ServerAction {
        event: event.into(),
        args: None,
        send: None,
        pending: None,
        concurrency: None,
        concurrency_key: None,
        debounce: None,
        section_id: None,
        on_error: None,
        optimistic: Vec::new(),
        seal: false,
        sealed: None,
        once: false,
    }
}

/// Shows a view: `navigate("/orders/881").presentation(Presentation::Sheet)`.
pub fn navigate(to: impl Into<Prop<String>>) -> NavigateAction {
    NavigateAction {
        to: to.into().into_value(),
        replace: None,
        presentation: None,
        once: false,
    }
}

/// `{ do: "back" }`: go back.
pub fn back() -> Action {
    new(ActionKind::Back)
}

/// `{ do: "openUrl" }`: open a URL outside the app.
pub fn open_url(url: impl Into<Prop<String>>) -> Action {
    new(ActionKind::OpenUrl {
        url: url.into().into_value(),
    })
}

/// Merges into state; values may be references (`json!({ "prev": state("liked") })`).
pub fn set_state(values: impl IntoObject) -> Action {
    new(ActionKind::SetState {
        values: values.into_object(),
    })
}

/// `{ do: "toggleState" }`: flip a boolean state key.
pub fn toggle_state(key: impl Into<String>) -> Action {
    new(ActionKind::ToggleState { key: key.into() })
}

/// Applies ops locally, with no network. Nodes inside may not be section references.
pub fn apply<O: Into<Op>>(ops: impl IntoIterator<Item = O>) -> Action {
    new(ActionKind::Apply {
        ops: ops.into_iter().map(Into::into).collect(),
    })
}

/// A `Vec<Action>` of mixed action kinds: `actions![set_state(..), server("save")]`
/// converts each element `Into<Action>`.
#[macro_export]
macro_rules! actions {
    ($($action:expr),* $(,)?) => {
        ::std::vec![$($crate::Action::from($action)),*]
    };
}

/// Runs actions in order, each after the previous one finished.
pub fn sequence<A: Into<Action>>(actions: impl IntoIterator<Item = A>) -> Action {
    new(ActionKind::Sequence {
        actions: actions.into_iter().map(Into::into).collect(),
    })
}

/// An explicit refresh; `.keep([..])` carries state keys over.
pub fn refresh() -> RefreshAction {
    RefreshAction {
        keep: Vec::new(),
        within: None,
        once: false,
    }
}

/// An app action with untyped params: `action("toast.show").param("text", "Saved")`.
/// Generated code has typed builders (`ToastShow::new("Saved")`).
pub fn action(name: impl Into<String>) -> AppAction {
    AppAction {
        name: name.into(),
        params: Vec::new(),
        once: false,
    }
}

impl Action {
    /// Whether running it sends an event: a `server` action, or a sequence with one in it. A `run` op can't
    /// (protocol §6.9).
    pub(crate) fn sends_event(&self) -> bool {
        match &self.kind {
            ActionKind::Server(_) => true,
            ActionKind::Sequence { actions } => actions.iter().any(Action::sends_event),
            _ => false,
        }
    }

    /// The action's `do`.
    pub fn name(&self) -> &str {
        match &self.kind {
            ActionKind::Server(_) => "server",
            ActionKind::Navigate { .. } => "navigate",
            ActionKind::Back => "back",
            ActionKind::OpenUrl { .. } => "openUrl",
            ActionKind::SetState { .. } => "setState",
            ActionKind::ToggleState { .. } => "toggleState",
            ActionKind::Apply { .. } => "apply",
            ActionKind::Sequence { .. } => "sequence",
            ActionKind::Refresh { .. } => "refresh",
            ActionKind::App { name, .. } => name,
        }
    }

    /// What the action does.
    pub fn kind(&self) -> &ActionKind {
        &self.kind
    }

    /// Fire at most once per node instance (protocol §7).
    pub fn once(mut self) -> Self {
        self.once = true;
        self
    }
}

impl From<ServerAction> for Action {
    fn from(mut s: ServerAction) -> Action {
        let once = std::mem::take(&mut s.once);
        Action {
            kind: ActionKind::Server(Box::new(s)),
            once,
        }
    }
}

impl From<NavigateAction> for Action {
    fn from(n: NavigateAction) -> Action {
        Action {
            kind: ActionKind::Navigate {
                to: n.to,
                replace: n.replace,
                presentation: n.presentation,
            },
            once: n.once,
        }
    }
}

impl From<RefreshAction> for Action {
    fn from(r: RefreshAction) -> Action {
        Action {
            kind: ActionKind::Refresh {
                keep: r.keep,
                within: r.within,
            },
            once: r.once,
        }
    }
}

impl From<AppAction> for Action {
    fn from(a: AppAction) -> Action {
        Action {
            kind: ActionKind::App {
                name: a.name,
                params: a.params,
            },
            once: a.once,
        }
    }
}

impl ServerAction {
    /// The event's args (any `Serialize` value that serializes to a JSON object; values may be state references).
    ///
    /// # Panics
    /// If `args` isn't a JSON object.
    pub fn args(mut self, args: impl Serialize) -> Self {
        self.args = Some(to_object(args, "server args"));
        self
    }

    /// Adds one arg.
    pub fn arg(mut self, name: impl Into<String>, value: impl Into<Value>) -> Self {
        self.args
            .get_or_insert_with(Object::new)
            .insert(name.into(), value.into());
        self
    }

    /// State keys to send with the event (protocol §7.3).
    pub fn send<K: Into<String>>(mut self, keys: impl IntoIterator<Item = K>) -> Self {
        self.send = Some(SendKeys::Keys(keys.into_iter().map(Into::into).collect()));
        self
    }

    /// Sends the whole state (for prototyping and devtools).
    pub fn send_all(mut self) -> Self {
        self.send = Some(SendKeys::All);
        self
    }

    /// Sends no state (the default; omitted on the wire).
    pub fn send_none(mut self) -> Self {
        self.send = Some(SendKeys::None);
        self
    }

    /// State key set true while the request is in flight.
    pub fn pending(mut self, key: impl Into<String>) -> Self {
        self.pending = Some(key.into());
        self
    }

    /// Concurrency among dispatches in the same scope.
    pub fn concurrency(mut self, c: Concurrency) -> Self {
        self.concurrency = Some(c);
        self
    }

    /// Narrows the concurrency scope (default: the event name).
    pub fn concurrency_key(mut self, key: impl Into<String>) -> Self {
        self.concurrency_key = Some(key.into());
        self
    }

    /// Debounce in milliseconds.
    pub fn debounce(mut self, ms: u64) -> Self {
        self.debounce = Some(ms.into());
        self
    }

    /// Runs on failure (protocol §7.3).
    pub fn on_error(mut self, action: impl Into<Action>) -> Self {
        self.on_error = Some(Box::new(action.into()));
        self
    }

    /// Applies ops locally the moment the action dispatches, rolled back if the request fails (protocol §7.3.2).
    /// Only `replace`, `update`, `insert`, `remove`, `move`, and `setState` are allowed, with no section references.
    pub fn optimistic<O: Into<Op>>(mut self, ops: impl IntoIterator<Item = O>) -> Self {
        self.optimistic = ops.into_iter().map(Into::into).collect();
        self
    }

    /// Seals the action's `args`: the encoder sends them as `sealed`, in place of `args`, and a handler registered with [`sealed`](crate::sealed) then runs with exactly
    /// those args (protocol §7.3.1). Sealed args are tamper-proof, not encrypted: the client can read them.
    /// They are constants (no state references). Needs [`App::seal_keys`](crate::App::seal_keys); otherwise
    /// encoding fails with `500 internal`.
    pub fn seal(mut self) -> Self {
        self.seal = true;
        self
    }

    /// Normally stamped by section expansion; set it only to override.
    pub fn section_id(mut self, id: impl Into<String>) -> Self {
        self.section_id = Some(id.into());
        self
    }

    /// Fire at most once per node instance (protocol §7).
    pub fn once(mut self) -> Self {
        self.once = true;
        self
    }
}

impl NavigateAction {
    /// Swaps the current view instead of stacking.
    pub fn replace(self) -> Self {
        self.replace_when(true)
    }

    /// `replace` from a boolean or a state reference.
    pub fn replace_when(mut self, replace: impl Into<Prop<bool>>) -> Self {
        self.replace = Some(replace.into().into_value());
        self
    }

    /// How the view is presented.
    pub fn presentation(mut self, p: Presentation) -> Self {
        self.presentation = Some(p);
        self
    }

    /// Fire at most once per node instance (protocol §7).
    pub fn once(mut self) -> Self {
        self.once = true;
        self
    }
}

impl RefreshAction {
    /// State keys carried over by an explicit refresh.
    pub fn keep<K: Into<String>>(mut self, keys: impl IntoIterator<Item = K>) -> Self {
        self.keep.extend(keys.into_iter().map(Into::into));
        self
    }

    /// Refresh at a random time within `ms`, to spread the load of a broadcast (protocol §6.10).
    pub fn within(mut self, ms: u64) -> Self {
        self.within = Some(ms);
        self
    }

    /// Fire at most once per node instance (protocol §7).
    pub fn once(mut self) -> Self {
        self.once = true;
        self
    }
}

impl AppAction {
    /// Sets one param.
    pub fn param(mut self, name: impl Into<Str>, value: impl Into<Value>) -> Self {
        self.set_param(name, value);
        self
    }

    /// Sets params from an object.
    ///
    /// # Panics
    /// If `params` isn't a JSON object.
    pub fn params(mut self, params: impl Serialize) -> Self {
        for (k, v) in to_object(params, "action params") {
            self.set_param(k, v);
        }
        self
    }

    /// In-place form of [`AppAction::param`] (used by generated builders).
    pub fn set_param(&mut self, name: impl Into<Str>, value: impl Into<Value>) {
        let name = name.into();
        let value = value.into();
        if let Some(slot) = self.params.iter_mut().find(|(k, _)| *k == name) {
            slot.1 = value;
        } else {
            self.params.push((name, value));
        }
    }

    /// Fire at most once per node instance (protocol §7).
    pub fn once(mut self) -> Self {
        self.once = true;
        self
    }
}
