//! The encoder: source output → canonical wire JSON (protocol §1: defaults and
//! empties omitted), checked against the client's catalog version
//! (catalog-format §3) in the same single pass of hash lookups.
//!
//! It writes JSON text directly into a buffer rather than building a
//! `serde_json::Value` tree first: there is no intermediate copy, and
//! containers are opened lazily, so anything stripped for an old client
//! (a prop, a handler, a whole child, an op) simply never gets written.

use crate::action::{Action, ActionKind, Concurrency, Presentation, SendKeys};
use crate::catalog::Catalog;
use crate::document::Document;
use crate::error::{Error, Logger, Result, StderrLogger};
use crate::json::Writer;
use crate::node::{Element, Node, Str};
use crate::ops::{Animate, Op, Position};
use serde::{Serialize, Serializer};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashSet;

/// Development fails responses on output bugs and sends error messages;
/// production strips and logs, and sends no message with a 5xx (protocol.md).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum Mode {
    /// Fails responses on output bugs (`catalog_incompatible`, `invalid_output`,
    /// section errors), validates output, and sends every error message.
    Development,
    /// Strips what the client's catalog version lacks, removes failed sections,
    /// and sends no `error.message` with a 5xx. The default.
    Production,
}

impl Mode {
    /// `VIEWDAT_MODE=development|production` (surrounding whitespace trimmed; an
    /// empty value counts as unset), else production, in every build profile.
    ///
    /// # Panics
    /// At startup, with a clear message, if `VIEWDAT_MODE` is set to anything
    /// else (a typo must not silently run the wrong mode).
    pub fn from_env() -> Mode {
        let var = match std::env::var("VIEWDAT_MODE") {
            Ok(v) => Some(v),
            Err(std::env::VarError::NotPresent) => None,
            Err(std::env::VarError::NotUnicode(_)) => panic!(
                "viewdat: VIEWDAT_MODE is not valid unicode; expected \"development\" or \"production\""
            ),
        };
        Mode::resolve(var.as_deref()).unwrap_or_else(|msg| panic!("{msg}"))
    }

    /// The mode for a `VIEWDAT_MODE` value (`None`: unset). Whitespace around
    /// the value is ignored, an empty value means unset, and unset means
    /// production.
    pub(crate) fn resolve(value: Option<&str>) -> std::result::Result<Mode, String> {
        match value.map(str::trim).filter(|v| !v.is_empty()) {
            Some("production") | None => Ok(Mode::Production),
            Some("development") => Ok(Mode::Development),
            Some(other) => Err(format!(
                "viewdat: invalid VIEWDAT_MODE {other:?}; expected \"development\" or \"production\" (or leave it unset for production)"
            )),
        }
    }

    /// `"development"` or `"production"`.
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Development => "development",
            Mode::Production => "production",
        }
    }
}

#[derive(Clone)]
enum Seg {
    Key(&'static str),
    Index(&'static str, usize),
    Slot(Str, usize),
    On(Str),
}

static STDERR: StderrLogger = StderrLogger;

/// What the encoder does with a `server` action that asks to be sealed (protocol §7.3.1).
pub(crate) enum Sealing {
    /// There is nothing to bind a seal to (or no way to make one): such an action is an encoding failure.
    Unavailable(&'static str),
    /// A section preview: no event is ever posted, so the action keeps its plain `args`.
    Preview,
    /// A view or an event response. Without keys it fails, and so does a path that can't be sealed;
    /// `sealed` replaces `args` for every client.
    #[cfg(feature = "sealing")]
    On {
        keys: Option<std::sync::Arc<crate::seal::Keys>>,
        /// The routed path (`None`: it doesn't decode). A document seals its own `path` instead.
        path: Option<String>,
    },
}

#[cfg(feature = "sealing")]
const NO_PATH: &str =
    "a sealed action needs a view or event response (there is no view path to bind the seal to)";
#[cfg(not(feature = "sealing"))]
const NO_PATH: &str = "sealed args need the `sealing` feature of the viewdat crate";

/// Encodes one response. Too new (or unknown) for the client:
/// - a component: the node is kept if it has a `fallback` valid at the
///   client's version (the client renders the fallback and the node stays
///   targetable), otherwise it is removed (and an op whose node is removed
///   is dropped);
/// - a prop, event, slot, token value, app action, or app-action param: stripped.
///
/// In development each of these is an error (`catalog_incompatible`).
pub struct Encoder<'a> {
    catalog: Option<&'a Catalog>,
    version: u32,
    dev: bool,
    validate: bool,
    logger: &'a dyn Logger,
    has_transitions: bool,
    /// > 0 while encoding a subtree the client never renders.
    unchecked: u32,
    path: Vec<Seg>,
    ids: Option<HashSet<String>>,
    stripped: Vec<String>,
    /// Source mode: section references are written as references (published batches).
    source: bool,
    /// Ids to look for, and those written (progressive documents' `deferred`).
    watch: Option<(HashSet<String>, HashSet<String>)>,
    sealing: Sealing,
}

impl Default for Encoder<'_> {
    fn default() -> Self {
        Encoder::new()
    }
}

impl<'a> Encoder<'a> {
    /// A canonicalizing encoder with no catalog checks (development mode).
    pub fn new() -> Self {
        Encoder {
            catalog: None,
            version: u32::MAX,
            dev: true,
            validate: false,
            logger: &STDERR,
            has_transitions: false,
            unchecked: 0,
            path: Vec::new(),
            ids: None,
            stripped: Vec::new(),
            source: false,
            watch: None,
            sealing: Sealing::Unavailable(NO_PATH),
        }
    }

    /// Seals the `seal: true` actions of this response (views and event responses).
    #[cfg(feature = "sealing")]
    pub(crate) fn sealing(
        mut self,
        keys: Option<std::sync::Arc<crate::seal::Keys>>,
        path: Option<String>,
    ) -> Self {
        self.sealing = Sealing::On { keys, path };
        self
    }

    /// A section preview: sealed actions keep their plain `args`.
    pub(crate) fn preview(mut self) -> Self {
        self.sealing = Sealing::Preview;
        self
    }

    /// Source mode, for published batches: no catalog checks, and section
    /// references are kept (as `{"section":..}`) for each subscriber's expansion.
    pub(crate) fn source(mut self) -> Self {
        self.source = true;
        self.sealing = Sealing::Unavailable(
            "a published batch has no view path to bind a seal to (a sealed action can't be published)",
        );
        self
    }

    /// Records which of `ids` are written (see [`Encoder::written`]).
    pub(crate) fn watch(mut self, ids: HashSet<String>) -> Self {
        self.watch = Some((ids, HashSet::new()));
        self
    }

    /// The watched ids that the last encode wrote.
    pub(crate) fn written(&mut self) -> HashSet<String> {
        self.watch
            .as_mut()
            .map(|(_, found)| std::mem::take(found))
            .unwrap_or_default()
    }

    /// Checks output against `catalog` at the client's version (default: the catalog's own).
    pub fn with_catalog(catalog: &'a Catalog) -> Self {
        Encoder {
            catalog: Some(catalog),
            version: catalog.version(),
            validate: true,
            has_transitions: catalog.has_token_group("transition"),
            ..Encoder::new()
        }
    }

    /// The client's catalog version (`Viewdat-Catalog: name@N`).
    pub fn version(mut self, version: u32) -> Self {
        self.version = version;
        self
    }

    /// Default development. Also resets `validate` to the mode's default.
    pub fn mode(mut self, mode: Mode) -> Self {
        self.dev = mode == Mode::Development;
        self.validate = self.dev && self.catalog.is_some();
        self
    }

    /// Full validation of props and app-action params against the catalog's schemas.
    pub fn validate(mut self, validate: bool) -> Self {
        self.validate = validate;
        self
    }

    /// Where stripped output is reported.
    pub fn logger(mut self, logger: &'a dyn Logger) -> Self {
        self.logger = logger;
        self
    }

    // ── Entry points ────────────────────────────────────────────────────────

    /// Encodes a document. Fails with 426 `upgrade_required` if even the root
    /// is too new and has no valid fallback (production).
    pub fn document(&mut self, d: &Document) -> Result<String> {
        let r = self.document_inner(d);
        self.ids = None;
        self.flush();
        r
    }

    fn document_inner(&mut self, d: &Document) -> Result<String> {
        self.ids = self.dev.then(HashSet::new);
        self.path.clear();
        // A document seals its own `path`, spelled however it likes (protocol §7.3.1).
        #[cfg(feature = "sealing")]
        if let Sealing::On { path, .. } = &mut self.sealing {
            *path = crate::seal::routed_path(d.path.as_deref().unwrap_or("/"));
        }
        let mut w = Writer::with_capacity(4096);
        w.raw("{\"viewdat\":");
        // A source document's own `viewdat` is ignored: the response says the server's version (protocol §8).
        w.str(crate::PROTOCOL_VERSION);
        w.raw(",\"path\":");
        w.str(d.path.as_deref().unwrap_or("/"));
        w.raw(",\"root\":");
        self.path.push(Seg::Key("root"));
        if let Some(root) = &d.root {
            self.document_root(root, &mut w)?;
        } else {
            w.raw("null");
        }
        self.path.pop();
        if !d.state.is_empty() {
            w.raw(",\"state\":");
            write_object(&mut w, &d.state);
        }
        if !d.channels.is_empty() {
            w.raw(",\"channels\":[");
            for (i, c) in d.channels.iter().enumerate() {
                if i > 0 {
                    w.byte(b',');
                }
                w.str(c);
            }
            w.byte(b']');
        }
        if !d.meta.is_empty() {
            w.raw(",\"meta\":");
            write_object(&mut w, &d.meta);
        }
        if let Some(theme) = &d.theme {
            w.raw(",\"theme\":");
            w.str(theme);
        }
        if d.refresh_on_focus || d.offline {
            w.raw(",\"options\":{");
            let mut first = true;
            if d.refresh_on_focus {
                w.member(&mut first, "refreshOnFocus");
                w.raw("true");
            }
            if d.offline {
                w.member(&mut first, "offline");
                w.raw(if d.offline_first { "\"first\"" } else { "true" });
            }
            w.byte(b'}');
        }
        w.byte(b'}');
        Ok(w.into_string())
    }

    /// Writes a document's root node, failing with 426 if it is too new and has no valid fallback.
    fn document_root(&mut self, root: &Node, w: &mut Writer) -> Result<()> {
        if !self.check_node(root)? {
            self.path.pop();
            let what = match root {
                Node::Element(e) => e.type_.to_string(),
                Node::Section(s) => format!("section {}", s.section),
                Node::Defer(d) => format!("defer {}", d.id),
            };
            self.flush();
            return Err(Error::new("upgrade_required")
                .with_status(426)
                .with_message(format!(
                    "the document root ({what}) is not available at {} and has no valid fallback",
                    self.client_name()
                )));
        }
        self.write_element(as_element(root), w)
    }

    /// Encodes a batch as a JSON array. Ops emptied by stripping are dropped.
    pub fn ops(&mut self, ops: &[Op]) -> Result<String> {
        let r = self.ops_inner(ops);
        self.ids = None;
        self.flush();
        r
    }

    fn ops_inner(&mut self, ops: &[Op]) -> Result<String> {
        let mut w = Writer::with_capacity(1024);
        self.path.clear();
        w.byte(b'[');
        let mut first = true;
        for (i, o) in ops.iter().enumerate() {
            self.ids = self.dev.then(HashSet::new);
            self.path.push(Seg::Index("ops", i));
            self.op(o, &mut w, &mut first)?;
            self.path.pop();
        }
        w.byte(b']');
        Ok(w.into_string())
    }

    /// Encodes one node; `None` if it was removed (production).
    pub fn node(&mut self, n: &Node) -> Result<Option<String>> {
        self.ids = self.dev.then(HashSet::new);
        self.path.clear();
        let r = (|| {
            if !self.check_node(n)? {
                return Ok(None);
            }
            let mut w = Writer::with_capacity(256);
            self.write_element(as_element(n), &mut w)?;
            Ok(Some(w.into_string()))
        })();
        self.ids = None;
        self.flush();
        r
    }

    /// Encodes one action; `None` if it was stripped (production).
    pub fn action(&mut self, a: &Action) -> Result<Option<String>> {
        self.path.clear();
        let r = (|| {
            if !self.check_action(a)? {
                return Ok(None);
            }
            let mut w = Writer::with_capacity(128);
            self.write_action(a, &mut w)?;
            Ok(Some(w.into_string()))
        })();
        self.flush();
        r
    }

    // ── Nodes ───────────────────────────────────────────────────────────────

    fn checking(&self) -> bool {
        self.catalog.is_some() && self.unchecked == 0
    }

    fn too_new(&self, since: Option<u32>) -> bool {
        since.is_none_or(|s| s > self.version)
    }

    /// Whether a node survives at the client's version, rejecting (dev: failing) if not.
    fn check_node(&mut self, n: &Node) -> Result<bool> {
        let e = match n {
            Node::Element(e) => e,
            Node::Section(_) if self.source => return Ok(true),
            Node::Section(s) => {
                return Err(self.fail(
                    "invalid_output",
                    format!("unexpanded section reference \"{}\"", s.section),
                ));
            }
            Node::Defer(d) => {
                return Err(self.fail("invalid_output", format!("unexpanded defer \"{}\"", d.id)));
            }
        };
        if !self.checking() {
            return Ok(true);
        }
        let since = self.cat().component_since(&e.type_);
        if !self.too_new(since) {
            return Ok(true);
        }
        if let Some(fb) = &e.fallback {
            self.path.push(Seg::Key("fallback"));
            let ok = self.check_node(fb)?;
            self.path.pop();
            if ok {
                return Ok(true);
            }
        }
        let what = match since {
            None => format!("unknown component {}", e.type_),
            Some(s) => format!("component {} needs {}", e.type_, self.catalog_at(s)),
        };
        self.reject(what, "and has no valid fallback")?;
        Ok(false)
    }

    /// Writes a node that [`check_node`](Self::check_node) accepted.
    fn write_element(&mut self, e: &Element, w: &mut Writer) -> Result<()> {
        if self.checking() && self.too_new(self.cat().component_since(&e.type_)) {
            // The client renders the fallback; the node itself stays so ops can still target it.
            self.unchecked += 1;
            let r = self.body(e, true, w);
            self.unchecked -= 1;
            r?;
            let fb = e
                .fallback
                .as_deref()
                .expect("check_node accepted a too-new node without a fallback");
            w.raw(",\"fallback\":");
            self.path.push(Seg::Key("fallback"));
            self.write_element(as_element(fb), w)?;
            self.path.pop();
        } else {
            self.body(e, false, w)?;
        }
        w.byte(b'}');
        Ok(())
    }

    /// Writes `{"type":...` up to (not including) the closing brace.
    fn body(&mut self, n: &Element, skip_fallback: bool, w: &mut Writer) -> Result<()> {
        let checking = self.checking();
        let v = self.version;
        w.raw("{\"type\":");
        w.str(&n.type_);
        if let Some(id) = &n.id {
            w.raw(",\"id\":");
            w.str(id);
            if let Some((watch, found)) = &mut self.watch
                && watch.contains(id)
            {
                found.insert(id.clone());
            }
            if let Some(ids) = &mut self.ids
                && !ids.insert(id.clone())
            {
                return Err(self.fail("invalid_output", format!("duplicate id \"{id}\"")));
            }
        }

        // props
        let validating = checking && self.validate;
        let mut kept: Vec<(&str, Cow<'_, Value>)> = Vec::new();
        let mut first = true;
        for (k, val) in &n.props {
            let mut val = Cow::Borrowed(val);
            if checking {
                let info = self.cat().prop_info(&n.type_, k);
                let since = info.map(|p| p.since);
                if since.is_none_or(|s| s > v) {
                    let what = match since {
                        None => format!("unknown prop {}.{k}", n.type_),
                        Some(s) => format!("prop {}.{k} needs {}", n.type_, self.catalog_at(s)),
                    };
                    self.reject(what, "")?;
                    continue;
                }
                if let Some(p) = info {
                    if p.breakpoints
                        && let Some(m) = breakpoint_map_of(&val)
                    {
                        match self.breakpoint_map(p.token, m, &n.type_, k)? {
                            MapCheck::Keep => {}
                            MapCheck::Remove => continue,
                            MapCheck::Replace(m) => val = Cow::Owned(m),
                        }
                    } else if let Some(group) = p.token
                        && !self.token_ok(group, &val, &n.type_, k)?
                    {
                        continue;
                    }
                }
            }
            if first {
                w.raw(",\"props\":{");
                first = false;
            } else {
                w.byte(b',');
            }
            w.key(k);
            self.scan_env(&val)?;
            w.value(&val);
            if validating {
                kept.push((k, val));
            }
        }
        if !first {
            w.byte(b'}');
        }
        if validating {
            let kept: Vec<(&str, &Value)> = kept.iter().map(|(k, v)| (*k, v.as_ref())).collect();
            let mut issues = Vec::new();
            self.cat()
                .validate_props(&n.type_, &kept, &mut |m| issues.push(m));
            for m in issues {
                self.invalid(m)?;
            }
        }

        // children
        if !n.children.is_empty() {
            if checking && !self.cat().has_slot(&n.type_, "children") {
                self.reject(format!("{} does not accept children", n.type_), "")?;
            } else {
                let types = if validating {
                    self.cat().allowed_types(&n.type_, "children")
                } else {
                    None
                };
                let mut open = false;
                for (i, c) in n.children.iter().enumerate() {
                    self.path.push(Seg::Index("children", i));
                    if self.check_node(c)? {
                        w.raw(if open { "," } else { ",\"children\":[" });
                        open = true;
                        self.write_child(c, types, w)?;
                    }
                    self.path.pop();
                }
                if open {
                    w.byte(b']');
                }
            }
        }

        // slots
        let mut slots_open = false;
        for (s, list) in &n.slots {
            if list.is_empty() {
                continue;
            }
            if checking {
                let since = self.cat().slot_since(&n.type_, s);
                if since.is_none_or(|x| x > v) {
                    let what = match since {
                        None => format!("unknown slot {}.{s}", n.type_),
                        Some(x) => format!("slot {}.{s} needs {}", n.type_, self.catalog_at(x)),
                    };
                    self.reject(what, "")?;
                    continue;
                }
            }
            let types = if validating {
                self.cat().allowed_types(&n.type_, s)
            } else {
                None
            };
            let mut open = false;
            for (i, c) in list.iter().enumerate() {
                self.path.push(Seg::Slot(s.clone(), i));
                if self.check_node(c)? {
                    if !open {
                        w.raw(if slots_open { "," } else { ",\"slots\":{" });
                        slots_open = true;
                        w.key(s);
                        w.byte(b'[');
                        open = true;
                    } else {
                        w.byte(b',');
                    }
                    self.write_child(c, types, w)?;
                }
                self.path.pop();
            }
            if open {
                w.byte(b']');
            }
        }
        if slots_open {
            w.byte(b'}');
        }

        // on
        let mut on_open = false;
        for (e, a) in &n.on {
            if checking {
                let since = self.cat().event_since(&n.type_, e);
                if since.is_none_or(|x| x > v) {
                    let what = match since {
                        None => format!("unknown event {}.{e}", n.type_),
                        Some(x) => format!("event {}.{e} needs {}", n.type_, self.catalog_at(x)),
                    };
                    self.reject(what, "")?;
                    continue;
                }
            }
            self.path.push(Seg::On(e.clone()));
            if self.check_action(a)? {
                w.raw(if on_open { "," } else { ",\"on\":{" });
                on_open = true;
                w.key(e);
                self.write_action(a, w)?;
            }
            self.path.pop();
        }
        if on_open {
            w.byte(b'}');
        }

        if let Some(vis) = &n.visible
            && *vis != Value::Bool(true)
        {
            w.raw(",\"visible\":");
            self.scan_env(vis)?;
            w.value(vis);
        }

        if !skip_fallback && let Some(fb) = &n.fallback {
            // This client knows the type, so it never renders the fallback: encode it unchecked.
            self.unchecked += 1;
            self.path.push(Seg::Key("fallback"));
            let r = (|| -> Result<()> {
                if self.check_node(fb)? {
                    w.raw(",\"fallback\":");
                    self.write_child(fb, None, w)?;
                }
                Ok(())
            })();
            self.path.pop();
            self.unchecked -= 1;
            r?;
        }
        if let Some(src) = &n.src {
            w.raw(",\"$src\":{\"section\":");
            w.str(&src.section);
            w.raw(",\"path\":");
            w.str(&src.path);
            if let Some(r) = &src.reference {
                w.raw(",\"ref\":");
                w.str(r);
            }
            w.byte(b'}');
        }
        Ok(())
    }

    /// Writes a node that `check_node` accepted: an element, or (source mode) a section reference.
    fn write_child(
        &mut self,
        n: &Node,
        types: Option<&crate::catalog::HashSet<String>>,
        w: &mut Writer,
    ) -> Result<()> {
        match n {
            Node::Element(e) => {
                self.write_element(e, w)?;
                self.check_type(types, &e.type_)
            }
            Node::Section(r) => {
                w.raw("{\"section\":");
                w.str(&r.section);
                if let Some(p) = &r.params {
                    w.raw(",\"params\":");
                    write_object(w, p);
                }
                if let Some(id) = &r.id {
                    w.raw(",\"id\":");
                    w.str(id);
                }
                if let Some(fb) = &r.fallback {
                    w.raw(",\"fallback\":");
                    self.write_element(fb, w)?;
                }
                w.byte(b'}');
                Ok(())
            }
            Node::Defer(_) => unreachable!("check_node rejects defers"),
        }
    }

    fn check_type(
        &mut self,
        types: Option<&crate::catalog::HashSet<String>>,
        t: &str,
    ) -> Result<()> {
        if let Some(types) = types
            && !types.contains(t)
        {
            let mut allowed: Vec<&str> = types.iter().map(String::as_str).collect();
            allowed.sort_unstable();
            self.invalid(format!(
                "{t} is not allowed here (allowed: {})",
                allowed.join(", ")
            ))?;
        }
        Ok(())
    }

    /// Token values (or arrays of them) must exist at the client's version. References are the client's to check.
    fn token_ok(&mut self, group: &str, v: &Value, owner: &str, key: &str) -> Result<bool> {
        match v {
            Value::String(s) => self.token_value_ok(group, s, owner, key),
            Value::Array(items) => {
                for item in items {
                    if let Value::String(s) = item
                        && !self.token_value_ok(group, s, owner, key)?
                    {
                        return Ok(false);
                    }
                }
                Ok(true)
            }
            _ => Ok(true),
        }
    }

    /// A breakpoint map (catalog-format §2): drops each key naming a breakpoint the client lacks
    /// (`base` always stays), and checks each remaining value against the plain value's token group.
    /// A too-new token value removes the whole prop. Values that are references are the client's.
    fn breakpoint_map(
        &mut self,
        group: Option<&str>,
        m: &serde_json::Map<String, Value>,
        owner: &str,
        key: &str,
    ) -> Result<MapCheck> {
        let mut dropped: Vec<&str> = Vec::new();
        for (bp, x) in m {
            if bp != "base" {
                let since = self.cat().token_since("breakpoint", bp);
                if self.too_new(since) {
                    let what = match since {
                        None => format!("{owner}.{key}: \"{bp}\" is not a breakpoint"),
                        Some(s) => format!(
                            "{owner}.{key}: breakpoint {bp} needs {} (key removed from the map)",
                            self.catalog_at(s)
                        ),
                    };
                    self.reject(what, "")?;
                    dropped.push(bp);
                    continue;
                }
            }
            if let Some(group) = group
                && !self.token_ok(group, x, owner, key)?
            {
                return Ok(MapCheck::Remove);
            }
        }
        if dropped.is_empty() {
            return Ok(MapCheck::Keep);
        }
        let mut out = m.clone();
        for bp in dropped {
            out.remove(bp);
        }
        Ok(MapCheck::Replace(Value::Object(out)))
    }

    fn token_value_ok(&mut self, group: &str, value: &str, owner: &str, key: &str) -> Result<bool> {
        let since = self.cat().token_since(group, value);
        if since.is_some_and(|s| s <= self.version) {
            return Ok(true);
        }
        let what = match since {
            None => format!("{owner}.{key}: \"{value}\" is not a {group} token"),
            Some(s) => format!(
                "{owner}.{key}: token {group}.{value} needs {}",
                self.catalog_at(s)
            ),
        };
        self.reject(what, "")?;
        Ok(false)
    }

    // ── Actions ─────────────────────────────────────────────────────────────

    /// Whether an action survives at the client's version, rejecting if not.
    fn check_action(&mut self, a: &Action) -> Result<bool> {
        let ActionKind::App { name, .. } = &a.kind else {
            return Ok(true);
        };
        if !self.checking() {
            return Ok(true);
        }
        if !name.contains('.') {
            self.reject(format!("unknown built-in action \"{name}\""), "")?;
            return Ok(false);
        }
        let since = self.cat().action_since(name);
        if self.too_new(since) {
            let what = match since {
                None => format!("unknown app action {name}"),
                Some(s) => format!("app action {name} needs {}", self.catalog_at(s)),
            };
            self.reject(what, "")?;
            return Ok(false);
        }
        Ok(true)
    }

    fn write_action(&mut self, a: &Action, w: &mut Writer) -> Result<()> {
        match &a.kind {
            ActionKind::Server(s) => {
                w.raw("{\"do\":\"server\",\"event\":");
                w.str(&s.event);
                match if s.seal { self.seal(s)? } else { None } {
                    Some(sealed) => {
                        w.raw(",\"sealed\":");
                        w.str(&sealed);
                    }
                    None => {
                        // Already sealed elsewhere (a remote section's platform, sections §8.2): passed through unopened.
                        if let Some(sealed) = &s.sealed {
                            w.raw(",\"sealed\":");
                            w.str(sealed);
                        } else if let Some(args) = &s.args {
                            w.raw(",\"args\":");
                            self.scan_env_object(args)?;
                            write_object(w, args);
                        }
                    }
                }
                match &s.send {
                    None | Some(SendKeys::None) => {}
                    Some(SendKeys::All) => w.raw(",\"send\":\"all\""),
                    Some(SendKeys::Keys(keys)) => {
                        w.raw(",\"send\":[");
                        for (i, k) in keys.iter().enumerate() {
                            if i > 0 {
                                w.byte(b',');
                            }
                            w.str(k);
                        }
                        w.byte(b']');
                    }
                }
                if let Some(p) = &s.pending {
                    w.raw(",\"pending\":");
                    w.str(p);
                }
                if let Some(c) = s.concurrency
                    && c != Concurrency::Queue
                {
                    w.raw(",\"concurrency\":");
                    w.str(c.as_str());
                }
                if let Some(k) = &s.concurrency_key
                    && *k != s.event
                {
                    w.raw(",\"concurrencyKey\":");
                    w.str(k);
                }
                if let Some(d) = &s.debounce {
                    w.raw(",\"debounce\":");
                    w.value(&Value::Number(d.clone()));
                }
                if let Some(sec) = &s.section_id {
                    w.raw(",\"sectionId\":");
                    w.str(sec);
                }
                if let Some(e) = &s.on_error {
                    self.path.push(Seg::Key("onError"));
                    if self.check_action(e)? {
                        w.raw(",\"onError\":");
                        self.write_action(e, w)?;
                    }
                    self.path.pop();
                }
                if !s.optimistic.is_empty() {
                    let at = w.buf.len();
                    w.raw(",\"optimistic\":[");
                    let mut first = true;
                    for (i, o) in s.optimistic.iter().enumerate() {
                        self.path.push(Seg::Index("optimistic", i));
                        if !matches!(
                            o,
                            Op::Replace { .. }
                                | Op::Root { .. }
                                | Op::Update { .. }
                                | Op::Insert { .. }
                                | Op::Remove { .. }
                                | Op::Move { .. }
                                | Op::SetState { .. }
                        ) {
                            return Err(self.fail(
                                "invalid_output",
                                format!(
                                    "optimistic can't hold a {} op (protocol §7.3.2)",
                                    o.name()
                                ),
                            ));
                        }
                        self.op(o, w, &mut first)?;
                        self.path.pop();
                    }
                    if first {
                        w.buf.truncate(at);
                    } else {
                        w.byte(b']');
                    }
                }
            }
            ActionKind::Navigate {
                to,
                replace,
                presentation,
            } => {
                w.raw("{\"do\":\"navigate\",\"to\":");
                w.value(to);
                if let Some(r) = replace
                    && *r != Value::Bool(false)
                {
                    w.raw(",\"replace\":");
                    w.value(r);
                }
                if let Some(p) = presentation
                    && *p != Presentation::Push
                {
                    w.raw(",\"presentation\":");
                    w.str(p.as_str());
                }
            }
            ActionKind::Back => w.raw("{\"do\":\"back\""),
            ActionKind::OpenUrl { url } => {
                w.raw("{\"do\":\"openUrl\",\"url\":");
                w.value(url);
            }
            ActionKind::SetState { values } => {
                w.raw("{\"do\":\"setState\",\"values\":");
                self.scan_env_object(values)?;
                write_object(w, values);
            }
            ActionKind::ToggleState { key } => {
                w.raw("{\"do\":\"toggleState\",\"key\":");
                w.str(key);
            }
            ActionKind::Refresh { keep, within } => {
                w.raw("{\"do\":\"refresh\"");
                write_keep(w, keep);
                if let Some(ms) = within {
                    w.raw(",\"within\":");
                    w.u64(*ms);
                }
            }
            ActionKind::Apply { ops } => {
                w.raw("{\"do\":\"apply\",\"ops\":[");
                let mut first = true;
                for (i, o) in ops.iter().enumerate() {
                    self.path.push(Seg::Index("ops", i));
                    self.op(o, w, &mut first)?;
                    self.path.pop();
                }
                w.byte(b']');
            }
            ActionKind::Sequence { actions } => {
                w.raw("{\"do\":\"sequence\",\"actions\":[");
                let mut first = true;
                for (i, s) in actions.iter().enumerate() {
                    self.path.push(Seg::Index("actions", i));
                    // A stripped step is skipped; the rest still run.
                    if self.check_action(s)? {
                        if !std::mem::take(&mut first) {
                            w.byte(b',');
                        }
                        self.write_action(s, w)?;
                    }
                    self.path.pop();
                }
                w.byte(b']');
            }
            ActionKind::App { name, params } => {
                let checking = self.checking();
                let validating = checking && self.validate;
                let mut kept: Vec<(&str, &Value)> = Vec::new();
                w.raw("{\"do\":");
                w.str(name);
                for (k, v) in params {
                    if checking {
                        let info = self.cat().param_info(name, k);
                        let since = info.map(|(s, _)| s);
                        if self.too_new(since) {
                            let what = match since {
                                None => format!("unknown param {name}.{k}"),
                                Some(s) => format!("param {name}.{k} needs {}", self.catalog_at(s)),
                            };
                            self.reject(what, "")?;
                            continue;
                        }
                        if let Some((_, Some(group))) = info
                            && !self.token_ok(group, v, name, k)?
                        {
                            continue;
                        }
                    }
                    w.byte(b',');
                    w.key(k);
                    self.scan_env(v)?;
                    w.value(v);
                    if validating {
                        kept.push((k, v));
                    }
                }
                if validating {
                    let mut issues = Vec::new();
                    self.cat()
                        .validate_params(name, &kept, &mut |m| issues.push(m));
                    for m in issues {
                        self.invalid(m)?;
                    }
                }
            }
        }
        if a.once {
            w.raw(",\"once\":true");
        }
        w.byte(b'}');
        Ok(())
    }

    /// The `sealed` of a `seal: true` action, `None` when it keeps its plain `args` (a preview), or the
    /// encoding failure (`500 internal`, in every mode).
    fn seal(&self, s: &crate::action::ServerAction) -> Result<Option<String>> {
        let fail = |what: &str| {
            Error::internal(format!(
                "can't seal \"{}\": {what} at {}",
                s.event,
                self.where_()
            ))
        };
        match &self.sealing {
            Sealing::Preview => Ok(None),
            Sealing::Unavailable(why) => Err(fail(why)),
            #[cfg(feature = "sealing")]
            Sealing::On { keys, path } => {
                let Some(keys) = keys else {
                    return Err(fail(
                        "the app has no seal keys (App::seal_keys), so nothing can be sealed",
                    ));
                };
                let Some(path) = path else {
                    return Err(fail(
                        "the path doesn't decode (an invalid percent sequence, or bytes that aren't UTF-8)",
                    ));
                };
                Ok(Some(keys.seal(&s.event, s.args.as_ref(), path)))
            }
        }
    }

    // ── Ops ─────────────────────────────────────────────────────────────────

    /// Writes one op (preceded by a comma unless it's the first), or nothing if it was emptied by stripping.
    fn op(&mut self, o: &Op, w: &mut Writer, first: &mut bool) -> Result<()> {
        let sep = |w: &mut Writer, first: &mut bool| {
            if !std::mem::take(first) {
                w.byte(b',');
            }
        };
        match o {
            Op::Replace {
                id,
                node,
                animate,
                if_exists,
            } => {
                self.path.push(Seg::Key("node"));
                if !self.check_node(node)? {
                    self.path.pop();
                    return Ok(());
                }
                sep(w, first);
                w.raw("{\"op\":\"replace\",\"id\":");
                w.str(id);
                w.raw(",\"node\":");
                self.write_child(node, None, w)?;
                self.path.pop();
                self.target(w, animate, *if_exists)?;
            }
            Op::Root { node, animate } => {
                self.path.push(Seg::Key("node"));
                // A node removed by encoding drops the op, like `replace`; `null` is a real value and is kept.
                if let Some(node) = node
                    && !self.check_node(node)?
                {
                    self.path.pop();
                    return Ok(());
                }
                sep(w, first);
                w.raw("{\"op\":\"root\",\"node\":");
                match node {
                    Some(node) => self.write_child(node, None, w)?,
                    None => w.raw("null"),
                }
                self.path.pop();
                self.target(w, animate, false)?;
            }
            Op::Insert {
                parent,
                nodes,
                slot,
                at,
                animate,
            } => {
                let mut open = false;
                for (i, n) in nodes.iter().enumerate() {
                    self.path.push(Seg::Index("nodes", i));
                    if self.check_node(n)? {
                        if !open {
                            sep(w, first);
                            w.raw("{\"op\":\"insert\",\"parent\":");
                            w.str(parent);
                            w.raw(",\"nodes\":[");
                            open = true;
                        } else {
                            w.byte(b',');
                        }
                        self.write_child(n, None, w)?;
                    }
                    self.path.pop();
                }
                if !open {
                    return Ok(());
                }
                w.byte(b']');
                write_slot_at(w, slot, at);
                self.target(w, animate, false)?;
            }
            Op::Update {
                id,
                props,
                on,
                visible,
                if_exists,
            } => {
                sep(w, first);
                w.raw("{\"op\":\"update\",\"id\":");
                w.str(id);
                if !props.is_empty() {
                    w.raw(",\"props\":{");
                    for (i, (k, v)) in props.iter().enumerate() {
                        if i > 0 {
                            w.byte(b',');
                        }
                        w.key(k);
                        match v {
                            Some(v) => {
                                self.scan_env(v)?;
                                w.value(v);
                            }
                            None => w.raw("null"),
                        }
                    }
                    w.byte(b'}');
                }
                let mut open = false;
                for (e, a) in on {
                    let write = match a {
                        None => true,
                        Some(a) => {
                            self.path.push(Seg::On(e.clone().into()));
                            let ok = self.check_action(a)?;
                            self.path.pop();
                            ok
                        }
                    };
                    if !write {
                        continue;
                    }
                    w.raw(if open { "," } else { ",\"on\":{" });
                    open = true;
                    w.key(e);
                    match a {
                        None => w.raw("null"),
                        Some(a) => {
                            self.path.push(Seg::On(e.clone().into()));
                            self.write_action(a, w)?;
                            self.path.pop();
                        }
                    }
                }
                if open {
                    w.byte(b'}');
                }
                if let Some(v) = visible {
                    w.raw(",\"visible\":");
                    self.scan_env(v)?;
                    w.value(v);
                }
                if *if_exists {
                    w.raw(",\"ifExists\":true");
                }
            }
            Op::Remove {
                id,
                animate,
                if_exists,
            } => {
                sep(w, first);
                w.raw("{\"op\":\"remove\",\"id\":");
                w.str(id);
                self.target(w, animate, *if_exists)?;
            }
            Op::Move {
                id,
                parent,
                slot,
                at,
                animate,
                if_exists,
            } => {
                sep(w, first);
                w.raw("{\"op\":\"move\",\"id\":");
                w.str(id);
                w.raw(",\"parent\":");
                w.str(parent);
                write_slot_at(w, slot, at);
                self.target(w, animate, *if_exists)?;
            }
            Op::SetState { values } => {
                sep(w, first);
                w.raw("{\"op\":\"setState\",\"values\":");
                self.scan_env_object(values)?;
                write_object(w, values);
            }
            Op::Meta { values } => {
                sep(w, first);
                w.raw("{\"op\":\"meta\",\"values\":");
                write_object(w, values);
            }
            Op::Run { action } => {
                if matches!(action.kind, ActionKind::Server(_)) {
                    return Err(self.fail(
                        "invalid_output",
                        "run can't dispatch a server action (protocol §6.9)".into(),
                    ));
                }
                self.path.push(Seg::Key("action"));
                if !self.check_action(action)? {
                    self.path.pop();
                    return Ok(());
                }
                sep(w, first);
                w.raw("{\"op\":\"run\",\"action\":");
                self.write_action(action, w)?;
                self.path.pop();
            }
            Op::Theme { theme } => {
                sep(w, first);
                w.raw("{\"op\":\"theme\",\"theme\":");
                match theme {
                    Some(t) => w.str(t),
                    None => w.raw("null"),
                }
            }
            Op::Subscribe { channel } | Op::Unsubscribe { channel } => {
                sep(w, first);
                w.raw("{\"op\":");
                w.str(o.name());
                w.raw(",\"channel\":");
                w.str(channel);
            }
        }
        w.byte(b'}');
        Ok(())
    }

    /// Writes `animate` and `ifExists`, omitting defaults.
    fn target(&mut self, w: &mut Writer, animate: &Animate, if_exists: bool) -> Result<()> {
        match animate {
            Animate::Off => {}
            Animate::Default => w.raw(",\"animate\":true"),
            Animate::Transition(t) => {
                let mut ok = true;
                if self.has_transitions && self.checking() {
                    let since = self.cat().token_since("transition", t);
                    if self.too_new(since) {
                        let what = match since {
                            None => format!("unknown transition \"{t}\""),
                            Some(s) => format!("transition \"{t}\" needs {}", self.catalog_at(s)),
                        };
                        self.reject(what, "(using the default animation)")?;
                        ok = false;
                    }
                }
                if ok {
                    w.raw(",\"animate\":");
                    w.str(t);
                } else {
                    w.raw(",\"animate\":true");
                }
            }
        }
        if if_exists {
            w.raw(",\"ifExists\":true");
        }
        Ok(())
    }

    // ── Environment references (protocol §4.4) ──────────────────────────────

    /// Development only: fails on an `$env` reference with a key outside the table, an `eq` or `min`
    /// outside the key's domain, a `breakpoint` the catalog has no group for (`invalid_output`), or a
    /// breakpoint name newer than the client (`catalog_incompatible`). Production never looks.
    fn scan_env(&self, v: &Value) -> Result<()> {
        if !self.dev {
            return Ok(());
        }
        match v {
            Value::Object(m) => self.scan_env_object(m),
            Value::Array(a) => a.iter().try_for_each(|x| self.scan_env(x)),
            _ => Ok(()),
        }
    }

    fn scan_env_object(&self, m: &serde_json::Map<String, Value>) -> Result<()> {
        if !self.dev || m.contains_key("$literal") {
            return Ok(());
        }
        if let Some(key) = m.get("$env") {
            return self.check_env(key, m.get("eq"), m.get("min"));
        }
        m.values().try_for_each(|x| self.scan_env(x))
    }

    fn check_env(&self, key: &Value, eq: Option<&Value>, min: Option<&Value>) -> Result<()> {
        let bad = |what: String| Err(self.fail("invalid_output", what));
        let key = key.as_str().unwrap_or_default();
        let domain = |ok: bool, what: &str| {
            if ok {
                Ok(())
            } else {
                bad(format!("$env \"{key}\": eq must be {what}"))
            }
        };
        if min.is_some() && key != "breakpoint" {
            return bad(format!("$env \"{key}\": min is only allowed on breakpoint"));
        }
        match key {
            "breakpoint" => {
                if let Some(cat) = self.catalog
                    && !cat.has_token_group("breakpoint")
                {
                    return bad(
                        "$env \"breakpoint\" needs a `breakpoint` token group in the catalog"
                            .into(),
                    );
                }
                if eq.is_some() && min.is_some() {
                    return bad("$env \"breakpoint\": eq and min can't be combined".into());
                }
                let (member, name) = match (eq, min) {
                    (None, None) => return Ok(()),
                    (Some(v), _) => ("eq", v),
                    (None, Some(v)) => ("min", v),
                };
                let Value::String(name) = name else {
                    return bad(format!("$env \"breakpoint\": {member} must be a string"));
                };
                let Some(cat) = self.catalog else {
                    return Ok(());
                };
                match cat.token_since("breakpoint", name) {
                    None => bad(format!(
                        "$env \"breakpoint\": {member} must be a value of the breakpoint token group"
                    )),
                    Some(s) if self.checking() && s > self.version => Err(self.fail(
                        "catalog_incompatible",
                        format!(
                            "$env \"breakpoint\": {member} \"{name}\" needs {} (client has {})",
                            self.catalog_at(s),
                            self.client_name()
                        ),
                    )),
                    Some(_) => Ok(()),
                }
            }
            "orientation" => domain(
                eq.is_none_or(|e| matches!(e.as_str(), Some("portrait" | "landscape"))),
                "\"portrait\" or \"landscape\"",
            ),
            "colorScheme" => domain(
                eq.is_none_or(|e| matches!(e.as_str(), Some("light" | "dark"))),
                "\"light\" or \"dark\"",
            ),
            "reducedMotion" => domain(eq.is_none_or(Value::is_boolean), "a boolean"),
            other => bad(format!("unknown $env key \"{other}\"")),
        }
    }

    // ── Reporting ───────────────────────────────────────────────────────────

    fn cat(&self) -> &'a Catalog {
        self.catalog.expect("checking without a catalog")
    }

    /// Something too new or unknown: an error in development, recorded for the log in production.
    fn reject(&mut self, what: String, suffix: &str) -> Result<()> {
        let sep = if suffix.is_empty() { "" } else { " " };
        let msg = format!(
            "{what}{sep}{suffix} (client has {}) at {}",
            self.client_name(),
            self.where_()
        );
        if self.dev {
            return Err(Error::new("catalog_incompatible")
                .with_status(500)
                .with_message(msg));
        }
        self.stripped.push(msg);
        Ok(())
    }

    /// A shape error found by validation: an error in development, logged in production.
    fn invalid(&mut self, what: String) -> Result<()> {
        let msg = format!("{what} at {}", self.where_());
        if self.dev {
            return Err(Error::new("invalid_output")
                .with_status(500)
                .with_message(msg));
        }
        self.logger.error(&format!("invalid output: {msg}"));
        Ok(())
    }

    fn fail(&self, code: &str, what: String) -> Error {
        Error::new(code)
            .with_status(500)
            .with_message(format!("{what} at {}", self.where_()))
    }

    fn flush(&mut self) {
        if !self.stripped.is_empty() {
            let n = self.stripped.len();
            self.logger.warn(&format!(
                "stripped {n} item(s) too new for the client:\n  {}",
                self.stripped.join("\n  ")
            ));
            self.stripped.clear();
        }
    }

    fn where_(&self) -> String {
        if self.path.is_empty() {
            return "(top)".into();
        }
        let mut s = String::new();
        for (i, seg) in self.path.iter().enumerate() {
            if i > 0 {
                s.push('.');
            }
            match seg {
                Seg::Key(k) => s.push_str(k),
                Seg::Index(k, i) => s.push_str(&format!("{k}[{i}]")),
                Seg::Slot(k, i) => s.push_str(&format!("slots.{k}[{i}]")),
                Seg::On(e) => s.push_str(&format!("on.{e}")),
            }
        }
        s
    }

    fn client_name(&self) -> String {
        format!(
            "{}@{}",
            self.catalog.map(Catalog::name).unwrap_or("catalog"),
            self.version
        )
    }

    fn catalog_at(&self, since: u32) -> String {
        format!(
            "{}@{since}",
            self.catalog.map(Catalog::name).unwrap_or("catalog")
        )
    }
}

/// What the catalog check makes of a breakpoint map prop.
enum MapCheck {
    /// Sent as is.
    Keep,
    /// A too-new token value: the prop is removed.
    Remove,
    /// Keys the client lacks were removed: send this instead.
    Replace(Value),
}

/// The value as a breakpoint map, rather than a plain value or a reference: an object with `base`.
fn breakpoint_map_of(v: &Value) -> Option<&serde_json::Map<String, Value>> {
    match v {
        Value::Object(m)
            if m.contains_key("base")
                && !m.contains_key("$state")
                && !m.contains_key("$env")
                && !m.contains_key("$literal") =>
        {
            Some(m)
        }
        _ => None,
    }
}

fn as_element(n: &Node) -> &Element {
    match n {
        Node::Element(e) => e,
        Node::Section(_) | Node::Defer(_) => {
            unreachable!("check_node rejects section references and defers")
        }
    }
}

fn write_object(w: &mut Writer, m: &serde_json::Map<String, Value>) {
    w.byte(b'{');
    for (i, (k, v)) in m.iter().enumerate() {
        if i > 0 {
            w.byte(b',');
        }
        w.key(k);
        w.value(v);
    }
    w.byte(b'}');
}

fn write_keep(w: &mut Writer, keep: &[String]) {
    if !keep.is_empty() {
        w.raw(",\"keep\":[");
        for (i, k) in keep.iter().enumerate() {
            if i > 0 {
                w.byte(b',');
            }
            w.str(k);
        }
        w.byte(b']');
    }
}

fn write_slot_at(w: &mut Writer, slot: &Option<String>, at: &Option<Position>) {
    if let Some(s) = slot
        && s != "children"
    {
        w.raw(",\"slot\":");
        w.str(s);
    }
    match at {
        None | Some(Position::End) => {}
        Some(Position::Start) => w.raw(",\"at\":\"start\""),
        Some(Position::Before(id)) => {
            w.raw(",\"at\":{\"before\":");
            w.str(id);
            w.byte(b'}');
        }
        Some(Position::After(id)) => {
            w.raw(",\"at\":{\"after\":");
            w.str(id);
            w.byte(b'}');
        }
    }
}

// ── Canonical JSON for builders (no catalog checks) ─────────────────────────

fn canonical<S: Serializer>(
    r: Result<Option<String>>,
    s: S,
) -> std::result::Result<S::Ok, S::Error> {
    use serde::ser::Error as _;
    match r {
        Ok(Some(text)) => serde_json::from_str::<Value>(&text)
            .map_err(S::Error::custom)?
            .serialize(s),
        Ok(None) => s.serialize_none(),
        Err(e) => Err(S::Error::custom(e)),
    }
}

/// Canonical wire form (protocol §1), with no catalog checks. Fails on unexpanded section references.
impl Serialize for Node {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        canonical(Encoder::new().node(self), s)
    }
}

impl Serialize for Element {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        canonical(Encoder::new().node(&Node::Element(self.clone())), s)
    }
}

impl Serialize for Document {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        canonical(Encoder::new().document(self).map(Some), s)
    }
}

impl Serialize for Op {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        let r = Encoder::new().ops(std::slice::from_ref(self)).map(|arr| {
            let inner = arr
                .strip_prefix('[')
                .and_then(|a| a.strip_suffix(']'))
                .unwrap_or("");
            (!inner.is_empty()).then(|| inner.to_owned())
        });
        canonical(r, s)
    }
}

impl Serialize for Action {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        canonical(Encoder::new().action(self), s)
    }
}

#[cfg(test)]
mod mode_tests {
    use super::Mode;

    #[test]
    fn resolves_the_mode_from_the_env_value() {
        assert_eq!(Mode::resolve(Some("production")), Ok(Mode::Production));
        assert_eq!(Mode::resolve(Some("development")), Ok(Mode::Development));
        assert_eq!(Mode::resolve(Some(" development\n")), Ok(Mode::Development));
        // Unset or empty is production, in every build profile (debug builds included).
        assert_eq!(Mode::resolve(None), Ok(Mode::Production));
        assert_eq!(Mode::resolve(Some("")), Ok(Mode::Production));
        assert_eq!(Mode::resolve(Some("  ")), Ok(Mode::Production));
    }

    #[test]
    fn an_invalid_value_is_a_clear_error() {
        let e = Mode::resolve(Some("prod")).unwrap_err();
        assert!(e.contains("invalid VIEWDAT_MODE \"prod\""), "{e}");
        assert!(e.contains("development") && e.contains("production"), "{e}");
        assert!(Mode::resolve(Some("Production")).is_err());
    }
}
