//! Reading source documents, nodes, actions, and ops from JSON (stored or
//! editor-built documents, CMS content, fixtures). Section references are
//! allowed wherever a node may appear.

use crate::action::{Action, ActionKind, Concurrency, Presentation, SendKeys, ServerAction};
use crate::document::Document;
use crate::node::{Element, Node, SectionRef};
use crate::ops::{Animate, Op, Position};
use crate::value::Object;
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};
use std::fmt;

/// JSON that isn't a valid source document, node, action, or op.
#[derive(Debug, Clone)]
pub struct ParseError(String);

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for ParseError {}

type R<T> = Result<T, ParseError>;

fn perr<T>(m: impl Into<String>) -> R<T> {
    Err(ParseError(m.into()))
}

fn obj<'a>(v: &'a Value, what: &str) -> R<&'a Map<String, Value>> {
    v.as_object()
        .ok_or_else(|| ParseError(format!("{what}: expected an object, got {v}")))
}

fn opt_str(m: &Map<String, Value>, k: &str, what: &str) -> R<Option<String>> {
    match m.get(k) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(other) => perr(format!("{what}.{k}: expected a string, got {other}")),
    }
}

fn req_str(m: &Map<String, Value>, k: &str, what: &str) -> R<String> {
    opt_str(m, k, what)?.ok_or_else(|| ParseError(format!("{what}: missing {k}")))
}

fn opt_obj(m: &Map<String, Value>, k: &str, what: &str) -> R<Option<Object>> {
    match m.get(k) {
        None => Ok(None),
        Some(Value::Object(o)) => Ok(Some(o.clone())),
        Some(other) => perr(format!("{what}.{k}: expected an object, got {other}")),
    }
}

fn opt_bool(m: &Map<String, Value>, k: &str, what: &str) -> R<bool> {
    match m.get(k) {
        None => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(other) => perr(format!("{what}.{k}: expected a boolean, got {other}")),
    }
}

fn str_list(v: &Value, what: &str) -> R<Vec<String>> {
    let a = v
        .as_array()
        .ok_or_else(|| ParseError(format!("{what}: expected an array")))?;
    a.iter()
        .map(|x| {
            x.as_str()
                .map(str::to_owned)
                .ok_or_else(|| ParseError(format!("{what}: expected strings")))
        })
        .collect()
}

/// The items of the list `m.k`, each parsed with `item`; `None` without one.
fn opt_list<T>(
    m: &Map<String, Value>,
    k: &str,
    what: &str,
    item: impl Fn(&Value) -> R<T>,
) -> R<Option<Vec<T>>> {
    match m.get(k) {
        None => Ok(None),
        Some(Value::Array(a)) => a.iter().map(item).collect::<R<_>>().map(Some),
        Some(other) => perr(format!("{what}.{k}: expected an array, got {other}")),
    }
}

fn nodes(v: &Value, what: &str) -> R<Vec<Node>> {
    let a = v
        .as_array()
        .ok_or_else(|| ParseError(format!("{what}: expected an array of nodes")))?;
    a.iter().map(Node::from_json).collect()
}

impl Node {
    /// A node (`{ "type": ... }`) or a section reference (`{ "section": ... }`).
    pub fn from_json(v: &Value) -> R<Node> {
        let m = obj(v, "node")?;
        if m.get("type").is_some() {
            return Element::from_json(v).map(Node::Element);
        }
        if let Some(Value::String(name)) = m.get("section") {
            let mut r = SectionRef {
                section: name.clone(),
                params: opt_obj(m, "params", "section")?,
                id: opt_str(m, "id", "section")?,
                fallback: None,
            };
            if let Some(fb) = m.get("fallback") {
                r.fallback = Some(Box::new(Element::from_json(fb)?));
            }
            return Ok(Node::Section(r));
        }
        perr(format!("not a node or section reference: {v}"))
    }
}

impl Element {
    /// Parses the wire JSON form (source output: section references and actions included).
    pub fn from_json(v: &Value) -> R<Element> {
        let m = obj(v, "node")?;
        let type_ = req_str(m, "type", "node")?;
        let what = format!("node {type_}");
        let mut e = Element::new(type_);
        e.id = opt_str(m, "id", &what)?;
        if let Some(p) = m.get("props") {
            for (k, v) in obj(p, &what)? {
                e.props.push((k.clone().into(), v.clone()));
            }
        }
        if let Some(c) = m.get("children") {
            e.children = nodes(c, &what)?;
        }
        if let Some(s) = m.get("slots") {
            for (k, list) in obj(s, &what)? {
                e.slots.push((k.clone().into(), nodes(list, &what)?));
            }
        }
        if let Some(on) = m.get("on") {
            for (k, a) in obj(on, &what)? {
                e.on.push((k.clone().into(), Action::from_json(a)?));
            }
        }
        e.visible = m.get("visible").cloned();
        if let Some(fb) = m.get("fallback") {
            e.fallback = Some(Box::new(Node::from_json(fb)?));
        }
        Ok(e)
    }
}

/// An op of a `server` action's `optimistic` (protocol §7.3.2).
fn optimistic_op(v: &Value) -> R<Op> {
    match Op::from_json(v)? {
        op @ (Op::Replace { .. }
        | Op::Update { .. }
        | Op::Insert { .. }
        | Op::Remove { .. }
        | Op::Move { .. }
        | Op::Root { .. }
        | Op::SetState { .. }) => Ok(op),
        _ => perr(format!("not allowed in optimistic (protocol §7.3.2): {v}")),
    }
}

impl Action {
    /// Parses the wire JSON form (source output: section references and actions included).
    pub fn from_json(v: &Value) -> R<Action> {
        let m = obj(v, "action")?;
        let name = req_str(m, "do", "action")?;
        let once = opt_bool(m, "once", "action")?;
        let what = format!("action {name}");
        let kind = match name.as_str() {
            "server" => {
                let send = match m.get("send") {
                    None => None,
                    Some(Value::String(s)) if s == "none" => Some(SendKeys::None),
                    Some(Value::String(s)) if s == "all" => Some(SendKeys::All),
                    Some(other) => Some(SendKeys::Keys(str_list(other, &what)?)),
                };
                let concurrency =
                    match opt_str(m, "concurrency", &what)? {
                        None => None,
                        Some(c) => Some(Concurrency::parse(&c).ok_or_else(|| {
                            ParseError(format!("{what}: unknown concurrency {c}"))
                        })?),
                    };
                let debounce = match m.get("debounce") {
                    None => None,
                    Some(Value::Number(n)) => Some(n.clone()),
                    Some(other) => {
                        return perr(format!("{what}.debounce: expected a number, got {other}"));
                    }
                };
                ActionKind::Server(Box::new(ServerAction {
                    event: req_str(m, "event", &what)?,
                    args: opt_obj(m, "args", &what)?,
                    send,
                    pending: opt_str(m, "pending", &what)?,
                    concurrency,
                    concurrency_key: opt_str(m, "concurrencyKey", &what)?,
                    debounce,
                    section_id: opt_str(m, "sectionId", &what)?,
                    on_error: m
                        .get("onError")
                        .map(Action::from_json)
                        .transpose()?
                        .map(Box::new),
                    optimistic: opt_list(m, "optimistic", &what, optimistic_op)?
                        .unwrap_or_default(),
                    seal: opt_bool(m, "seal", &what)?,
                    sealed: opt_str(m, "sealed", &what)?,
                    once: false,
                }))
            }
            "navigate" => {
                ActionKind::Navigate {
                    to: m
                        .get("to")
                        .cloned()
                        .ok_or_else(|| ParseError(format!("{what}: missing to")))?,
                    replace: m.get("replace").cloned(),
                    presentation: match opt_str(m, "presentation", &what)? {
                        None => None,
                        Some(p) => Some(Presentation::parse(&p).ok_or_else(|| {
                            ParseError(format!("{what}: unknown presentation {p}"))
                        })?),
                    },
                }
            }
            "back" => ActionKind::Back,
            "openUrl" => ActionKind::OpenUrl {
                url: m
                    .get("url")
                    .cloned()
                    .ok_or_else(|| ParseError(format!("{what}: missing url")))?,
            },
            "setState" => ActionKind::SetState {
                values: opt_obj(m, "values", &what)?
                    .ok_or_else(|| ParseError(format!("{what}: missing values")))?,
            },
            "toggleState" => ActionKind::ToggleState {
                key: req_str(m, "key", &what)?,
            },
            "apply" => ActionKind::Apply {
                ops: opt_list(m, "ops", &what, Op::from_json)?
                    .ok_or_else(|| ParseError(format!("{what}: missing ops")))?,
            },
            "sequence" => ActionKind::Sequence {
                actions: opt_list(m, "actions", &what, Action::from_json)?
                    .ok_or_else(|| ParseError(format!("{what}: missing actions")))?,
            },
            "refresh" => ActionKind::Refresh {
                keep: m
                    .get("keep")
                    .map(|k| str_list(k, &what))
                    .transpose()?
                    .unwrap_or_default(),
                within: m.get("within").and_then(Value::as_u64),
            },
            _ => ActionKind::App {
                name: name.clone(),
                params: m
                    .iter()
                    .filter(|(k, _)| *k != "do" && *k != "once")
                    .map(|(k, v)| (k.clone().into(), v.clone()))
                    .collect(),
            },
        };
        Ok(Action { kind, once })
    }
}

fn animate(m: &Map<String, Value>, what: &str) -> R<Animate> {
    Ok(match m.get("animate") {
        None | Some(Value::Bool(false)) => Animate::Off,
        Some(Value::Bool(true)) => Animate::Default,
        Some(Value::String(s)) => Animate::Transition(s.clone()),
        Some(other) => {
            return perr(format!(
                "{what}.animate: expected a boolean or string, got {other}"
            ));
        }
    })
}

fn position(m: &Map<String, Value>, what: &str) -> R<Option<Position>> {
    Ok(match m.get("at") {
        None => None,
        Some(Value::String(s)) if s == "start" => Some(Position::Start),
        Some(Value::String(s)) if s == "end" => Some(Position::End),
        Some(Value::Object(o)) if o.get("before").is_some() => {
            Some(Position::Before(req_str(o, "before", what)?))
        }
        Some(Value::Object(o)) if o.get("after").is_some() => {
            Some(Position::After(req_str(o, "after", what)?))
        }
        Some(other) => return perr(format!("{what}.at: invalid position {other}")),
    })
}

impl Op {
    /// Parses the wire JSON form (source output: section references and actions included).
    pub fn from_json(v: &Value) -> R<Op> {
        let m = obj(v, "op")?;
        let name = req_str(m, "op", "op")?;
        let what = format!("op {name}");
        let w = what.as_str();
        Ok(match name.as_str() {
            "replace" => Op::Replace {
                id: req_str(m, "id", w)?,
                node: Node::from_json(
                    m.get("node")
                        .ok_or_else(|| ParseError(format!("{w}: missing node")))?,
                )?,
                animate: animate(m, w)?,
                if_exists: opt_bool(m, "ifExists", w)?,
            },
            "root" => Op::Root {
                node: match m.get("node") {
                    Some(Value::Null) => None,
                    Some(n) => Some(Node::from_json(n)?),
                    None => return perr(format!("{w}: missing node")),
                },
                animate: animate(m, w)?,
            },
            "insert" => Op::Insert {
                parent: req_str(m, "parent", w)?,
                nodes: nodes(
                    m.get("nodes")
                        .ok_or_else(|| ParseError(format!("{w}: missing nodes")))?,
                    w,
                )?,
                slot: opt_str(m, "slot", w)?,
                at: position(m, w)?,
                animate: animate(m, w)?,
            },
            "update" => Op::Update {
                id: req_str(m, "id", w)?,
                props: opt_obj(m, "props", w)?
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(k, v)| (k, if v.is_null() { None } else { Some(v) }))
                    .collect(),
                on: match m.get("on") {
                    None => Vec::new(),
                    Some(on) => obj(on, w)?
                        .iter()
                        .map(|(k, a)| {
                            Ok((
                                k.clone(),
                                if a.is_null() {
                                    None
                                } else {
                                    Some(Action::from_json(a)?)
                                },
                            ))
                        })
                        .collect::<R<Vec<_>>>()?,
                },
                visible: m.get("visible").cloned(),
                if_exists: opt_bool(m, "ifExists", w)?,
            },
            "remove" => Op::Remove {
                id: req_str(m, "id", w)?,
                animate: animate(m, w)?,
                if_exists: opt_bool(m, "ifExists", w)?,
            },
            "move" => Op::Move {
                id: req_str(m, "id", w)?,
                parent: req_str(m, "parent", w)?,
                slot: opt_str(m, "slot", w)?,
                at: position(m, w)?,
                animate: animate(m, w)?,
                if_exists: opt_bool(m, "ifExists", w)?,
            },
            "setState" => Op::SetState {
                values: opt_obj(m, "values", w)?
                    .ok_or_else(|| ParseError(format!("{w}: missing values")))?,
            },
            "meta" => Op::Meta {
                values: opt_obj(m, "values", w)?.unwrap_or_default(),
            },
            "run" => {
                let action = Action::from_json(
                    m.get("action")
                        .ok_or_else(|| ParseError(format!("{w}: missing action")))?,
                )?;
                if matches!(action.kind, ActionKind::Server(_)) {
                    return perr("run can't dispatch a server action (protocol §6.9)");
                }
                Op::Run { action }
            }
            "subscribe" => Op::Subscribe {
                channel: req_str(m, "channel", w)?,
            },
            "unsubscribe" => Op::Unsubscribe {
                channel: req_str(m, "channel", w)?,
            },
            "theme" => Op::Theme {
                theme: match m.get("theme") {
                    Some(Value::String(s)) => Some(s.clone()),
                    Some(Value::Null) => None,
                    other => {
                        return perr(format!(
                            "{w}: theme must be a string or null, got {other:?}"
                        ));
                    }
                },
            },
            other => return perr(format!("unknown op {other}")),
        })
    }
}

impl Document {
    /// A stored or authored document (section references allowed).
    pub fn from_json(v: &Value) -> R<Document> {
        let m = obj(v, "document")?;
        let mut d = match m.get("root") {
            Some(Value::Null) => Document::empty(),
            Some(r) => Document::new(Node::from_json(r)?),
            None => return perr("document: missing root"),
        };
        d.viewdat = opt_str(m, "viewdat", "document")?;
        d.path = opt_str(m, "path", "document")?;
        d.state = opt_obj(m, "state", "document")?.unwrap_or_default();
        d.meta = opt_obj(m, "meta", "document")?.unwrap_or_default();
        d.theme = opt_str(m, "theme", "document")?;
        if let Some(s) = m.get("channels") {
            d.channels = str_list(s, "document.channels")?;
        }
        if let Some(o) = m.get("options") {
            let o = obj(o, "document.options")?;
            d.refresh_on_focus = opt_bool(o, "refreshOnFocus", "document.options")?;
            match o.get("offline") {
                Some(Value::String(s)) if s == "first" => {
                    d.offline = true;
                    d.offline_first = true;
                }
                _ => d.offline = opt_bool(o, "offline", "document.options")?,
            }
        }
        Ok(d)
    }
}

macro_rules! deserialize_via_json {
    ($($t:ty),*) => {$(
        impl<'de> Deserialize<'de> for $t {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let v = Value::deserialize(d)?;
                <$t>::from_json(&v).map_err(serde::de::Error::custom)
            }
        }
    )*};
}
deserialize_via_json!(Node, Element, Action, Op, Document);
