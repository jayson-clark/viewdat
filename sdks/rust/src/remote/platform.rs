//! A platform, as its host sees it: loading its views (sections §8.1), and forwarding its events (§8.3) and batches (§8.4).

use super::failed;
use super::rewrite::{
    MAX_OPS, Rewriter, check_batch, invalid, is_platform_path, not_a_platform_path,
    split_section_id,
};
use super::signature::{PUBLISH_KEY, verify_signature};
use super::transport::{
    DEFAULT_TIMEOUT, MAX_ANSWER_BYTES, RemoteTransport, header_name, header_value, send,
};
use crate::app::{AppHandle, Dimension};
use crate::ctx::Ctx;
use crate::error::{Error, Result};
use crate::http::EventRequest;
use crate::node::Node;
use crate::ops::Op;
use crate::seal::check_keys;
use crate::util::{cut, quoted};
use crate::value::Object;
use bytes::Bytes;
use futures::FutureExt;
use futures::future::BoxFuture;
use http::header::{ACCEPT, CONTENT_TYPE};
use http::{HeaderMap, HeaderValue, Method};
use serde_json::{Map, Value};
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

/// Whether `ns` is a remote's namespace: `^[a-z][a-z0-9-]*$`.
fn valid_namespace(ns: &str) -> bool {
    let mut b = ns.bytes();
    b.next().is_some_and(|c| c.is_ascii_lowercase())
        && b.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

type HeadersFn =
    Arc<dyn Fn(Ctx) -> BoxFuture<'static, Result<Vec<(String, String)>>> + Send + Sync>;

/// A platform: another Viewdat server whose views this app (the host) shows as remote sections (sections §8).
/// Register it with [`App::remote`](crate::App::remote), and show one of its views from a section's render with
/// [`view`](Remote::view). Its ids, state keys, events, and channels go under `ns/`; events named `ns/...` are
/// forwarded to it, and batches it signs are published on `ns/{channel}`. Cheap to clone.
///
/// ```no_run
/// # use viewdat::{App, Catalog, Ctx, Remote, SectionDef};
/// # fn f(catalog: Catalog) {
/// let acme = Remote::new("acme", "https://menu.acme.com/ui", "acme-menu")
///     .headers(|ctx: Ctx| async move { Ok(vec![("Authorization", "Bearer visitor-token")]) })
///     .publish_keys([("k1", "the-secret-the-platform-signs-with-0123456789")]);
/// let menu = acme.clone();
/// let app = App::new(catalog)
///     .remote(acme)
///     .section("menu", SectionDef::new(move |ctx: Ctx| {
///         let menu = menu.clone();
///         async move { menu.view(&ctx, "/menu/store-5").await }
///     }))
///     .build();
/// # let _ = app; }
/// ```
#[derive(Clone)]
#[must_use]
pub struct Remote {
    pub(crate) ns: Arc<str>,
    base_url: Arc<str>,
    part: Arc<str>,
    headers: Option<HeadersFn>,
    publish_keys: Arc<[(String, String)]>,
    timeout: Duration,
    transport: Option<Arc<dyn RemoteTransport>>,
}

impl std::fmt::Debug for Remote {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Remote")
            .field("ns", &self.ns)
            .field("base_url", &self.base_url)
            .field("part", &self.part)
            .field("timeout", &self.timeout)
            .finish_non_exhaustive()
    }
}

impl Remote {
    /// A platform under namespace `ns` (`^[a-z][a-z0-9-]*$`, e.g. `acme`), at `base_url` (an http(s) URL, e.g.
    /// `https://menu.acme.com/ui`), whose catalog is part `part` of this app's catalog (catalog-format §4): the
    /// host sends the visitor's version of it.
    ///
    /// # Panics
    /// If the namespace or the URL is malformed.
    pub fn new(ns: &str, base_url: &str, part: &str) -> Self {
        assert!(
            valid_namespace(ns),
            "viewdat: remote \"{ns}\": a namespace is a lowercase name (a-z, 0-9, -)"
        );
        assert!(
            base_url.starts_with("http://") || base_url.starts_with("https://"),
            "viewdat: remote \"{ns}\": the base URL must be an http(s) URL"
        );
        Remote {
            ns: ns.into(),
            base_url: base_url.trim_end_matches('/').into(),
            part: part.into(),
            headers: None,
            publish_keys: Arc::new([]),
            timeout: DEFAULT_TIMEOUT,
            transport: None,
        }
    }

    /// Headers for every request to the platform, typically a short-lived token for the visitor, with the
    /// platform as its audience (sections §8.5). An error fails the request (a section's render, or the event).
    pub fn headers<F, Fut, I, K, V>(mut self, headers: F) -> Self
    where
        F: Fn(Ctx) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<I>> + Send + 'static,
        I: IntoIterator<Item = (K, V)>,
        K: Into<String>,
        V: Into<String>,
    {
        self.headers = Some(Arc::new(move |ctx| {
            headers(ctx)
                .map(|r| r.map(|i| i.into_iter().map(|(k, v)| (k.into(), v.into())).collect()))
                .boxed()
        }));
        self
    }

    /// The keys the platform signs forwarded channel batches with (sections §8.4), as `(kid, secret)` pairs: any
    /// of them is accepted. A `kid` is 1 to 32 characters from `A-Za-z0-9_-`; a secret is at least 32 bytes (UTF-8)
    /// of high-entropy text (the base64 of 32 random bytes, say). Without keys, the publish endpoint refuses everything.
    ///
    /// # Panics
    /// On a malformed or duplicate `kid`, or a short secret.
    pub fn publish_keys<K: Into<String>, S: Into<String>>(
        mut self,
        keys: impl IntoIterator<Item = (K, S)>,
    ) -> Self {
        let keys: Vec<(String, String)> = keys
            .into_iter()
            .map(|(k, s)| (k.into(), s.into()))
            .collect();
        if let Err(e) = check_keys(PUBLISH_KEY, &keys) {
            panic!("viewdat: {e}");
        }
        self.publish_keys = keys.into();
        self
    }

    /// How long a request to the platform may take. Default 10 s.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// The transport of requests to the platform (a proxy, another client, tests). Default: a `reqwest` client.
    pub fn transport(mut self, transport: impl RemoteTransport) -> Self {
        self.transport = Some(Arc::new(transport));
        self
    }

    /// Loads the platform view at `path` (a platform path: a single leading `/`, no `.` or `..` segment) and
    /// returns it as the section's output (sections §8.1), or `None` when there is nothing to show: the
    /// platform view is empty, or the visitor's app doesn't have the platform's catalog part. Its state and
    /// channels join the response, and its caching limits the response's. Fails with `502 remote_failed` when
    /// the platform doesn't answer with a document (the reference's `fallback` then applies), and with
    /// `500 internal` when the remote isn't registered with the context's app ([`App::remote`](crate::App::remote))
    /// or `path` isn't a platform path.
    pub async fn view(&self, ctx: &Ctx, path: &str) -> Result<Option<Node>> {
        let registered = ctx
            .inner
            .app
            .remotes
            .get(&*self.ns)
            .is_some_and(|r| Arc::ptr_eq(&r.ns, &self.ns));
        let (true, Some(sink)) = (registered, &ctx.remote) else {
            return Err(Error::internal(format!(
                "remote \"{}\" isn't registered with this app: pass it to App::remote",
                self.ns
            )));
        };
        if !is_platform_path(path) {
            return Err(Error::internal(format!(
                "remote \"{}\": {} isn't a platform path (sections §8)",
                self.ns,
                quoted(path)
            )));
        }
        let Some(mut headers) = self.request_headers(ctx).await? else {
            // Another version of the app may have the part.
            sink.vary(Dimension::Catalog);
            return Ok(None);
        };
        let what = format!("GET {}", quoted(path));
        let sent = headers.clone();
        headers.insert(ACCEPT, HeaderValue::from_static(crate::http::CONTENT_TYPE));
        let res = self
            .request(Method::GET, path, headers, Bytes::new())
            .await?;
        // A failed answer (its fallback is used) leaves the host's caching alone.
        let status = res.status().as_u16();
        if status != 200 && status != 204 {
            return Err(failed(format!("{what} answered {status}")));
        }
        if status == 204 {
            sink.note_caching(res.headers(), &sent);
            return Ok(None);
        }
        let mut doc = answer_json(&res, &what)?;
        let Some(fields) = doc.as_object_mut().filter(|m| m.contains_key("root")) else {
            return Err(failed(format!(
                "{what} answered something that isn't a document"
            )));
        };
        // Events post to the path the platform says the view is at, which must be a platform path too.
        let at = match fields.remove("path") {
            Some(Value::String(p)) => p,
            _ => path.to_owned(),
        };
        if !is_platform_path(&at) {
            return Err(failed(format!(
                "{what} answered a document whose path {} isn't a platform path",
                quoted(&at)
            )));
        }
        let empty = doc["root"].is_null();
        let d = Rewriter::new(&*self.ns, at).document(doc)?;
        let root = match d.root {
            Some(r) => Some(Node::from_json(&r).map_err(|e| {
                failed(format!(
                    "{what} answered a document whose root doesn't parse: {}",
                    cut(&e.to_string(), 200)
                ))
            })?),
            None if empty => None,
            None => {
                return Err(failed(format!(
                    "{what} answered a document whose root isn't a node"
                )));
            }
        };
        sink.add(d.state, d.channels, d.size)?;
        sink.note_caching(res.headers(), &sent);
        Ok(root)
    }

    /// The headers of every request to the platform, or `None` when the visitor's app doesn't have its part.
    async fn request_headers(&self, ctx: &Ctx) -> Result<Option<HeaderMap>> {
        let client = ctx.client_info();
        let Some(version) = ctx
            .inner
            .app
            .catalog
            .part_version(&self.part, Some(client.catalog_version))
        else {
            return Ok(None);
        };
        let mut h = HeaderMap::new();
        h.insert("viewdat-protocol", header_value(&client.protocol)?);
        h.insert(
            "viewdat-catalog",
            header_value(&format!("{}@{version}", self.part))?,
        );
        for (name, v) in [
            ("viewdat-platform", &client.platform),
            ("viewdat-app-version", &client.app_version),
            ("viewdat-locale", &client.locale),
            ("viewdat-timezone", &client.timezone),
        ] {
            if let Some(v) = v {
                h.insert(name, header_value(v)?);
            }
        }
        if let Some(hook) = &self.headers {
            // What it reads isn't the section's own read: what the platform's answer varies on is added to the
            // host's instead (sections §8.1).
            let ctx = Ctx {
                reads: None,
                ..ctx.clone()
            };
            for (k, v) in hook(ctx).await? {
                h.insert(header_name(&k)?, header_value(&v)?);
            }
        }
        Ok(Some(h))
    }

    async fn request(
        &self,
        method: Method,
        path: &str,
        headers: HeaderMap,
        body: Bytes,
    ) -> Result<http::Response<Bytes>> {
        let mut req = http::Request::builder()
            .method(method)
            .uri(format!("{}{path}", self.base_url))
            .body(body)
            .map_err(|e| {
                failed(format!(
                    "{}{} isn't a URL: {e}",
                    self.base_url,
                    quoted(path)
                ))
            })?;
        *req.headers_mut() = headers;
        send(self.transport.as_ref(), self.timeout, req).await
    }

    /// Forwards an event of this remote (`ns/event`) to the platform and answers with its ops, rewritten
    /// (sections §8.3). Errors are returned as the platform answered them, their ops rewritten, with a status that says
    /// nothing about the host itself ([`error_status`]). A `401` refuses the host's credentials, which is the host's
    /// failure (`502 remote_failed`).
    pub(crate) async fn forward(
        &self,
        ctx: &Ctx,
        req: &EventRequest,
        idempotency_key: Option<&str>,
    ) -> Result<Vec<Op>> {
        let at = split_section_id(req.section_id.as_deref())?;
        let Some(mut headers) = self.request_headers(ctx).await? else {
            return Err(Error::bad_request(
                "unknown_event",
                format!(
                    "event {}: this app version doesn't have the catalog part \"{}\"",
                    quoted(&req.event),
                    self.part
                ),
            ));
        };
        headers.insert(ACCEPT, HeaderValue::from_static(crate::http::CONTENT_TYPE));
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if let Some(k) = idempotency_key {
            headers.insert("viewdat-idempotency-key", header_value(k)?);
        }
        let body = self.event_body(req, at.section_id);
        let res = self.request(Method::POST, &at.path, headers, body).await?;
        self.event_answer(&at.path, &res)
    }

    /// The platform's own event request: without the namespace, and with only its part of the state.
    fn event_body(&self, req: &EventRequest, section_id: Option<String>) -> Bytes {
        let prefix = format!("{}/", self.ns);
        let state: Object = req
            .state
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(k, v)| Some((k.strip_prefix(&prefix)?.to_owned(), v.clone())))
            .collect();
        let mut body = Map::new();
        body.insert(
            "event".into(),
            Value::from(req.event.strip_prefix(&prefix).unwrap_or(&req.event)),
        );
        body.insert("state".into(), Value::Object(state));
        match &req.sealed {
            Some(sealed) => {
                body.insert("sealed".into(), Value::from(sealed.as_str()));
            }
            // A request without args reads as `{}` here: the platform reads no args as `{}` too.
            None if req.args.as_object().is_some_and(|a| !a.is_empty()) => {
                body.insert("args".into(), req.args.clone());
            }
            None => {}
        }
        if let Some(sid) = section_id {
            body.insert("sectionId".into(), Value::from(sid));
        }
        Bytes::from(Value::Object(body).to_string())
    }

    /// The ops of the platform's answer to an event posted to `path`, rewritten, or its error.
    fn event_answer(&self, path: &str, res: &http::Response<Bytes>) -> Result<Vec<Op>> {
        let what = format!("POST {}", quoted(path));
        let status = res.status();
        if status.is_redirection() || status.is_informational() {
            return Err(failed(format!(
                "{what} answered a redirect ({}), which isn't followed",
                status.as_u16()
            )));
        }
        if status == http::StatusCode::UNAUTHORIZED {
            return Err(failed(format!(
                "{what}: the platform refused the host's credentials (401)"
            )));
        }
        let mut answer = answer_json(res, &format!("{what} ({})", status.as_u16()))?;
        let rw = Rewriter::new(&*self.ns, path);
        let ops = match answer.get_mut("ops").map(Value::take) {
            Some(Value::Array(list)) => Some(list),
            _ => None,
        };
        if status.is_success() {
            let ops = ops.ok_or_else(|| failed(format!("{what} answered without ops")))?;
            return serde_json::from_value(Value::Array(rw.batch(ops)?)).map_err(|e| {
                failed(format!(
                    "{what} answered ops that don't parse: {}",
                    cut(&e.to_string(), 200)
                ))
            });
        }
        // The platform's error is answered as it is: malformed ops of it are left out.
        let ops: Vec<Value> = ops
            .into_iter()
            .flatten()
            .take(MAX_OPS)
            .filter_map(|o| rw.op(o).ok()?)
            .collect();
        // None when the rewriting stopped at the limit (`spend(0)` fails then): the ones before it may not make sense alone.
        let ops: Vec<Op> = match rw.spend(0).and_then(|()| check_batch(&ops)) {
            Ok(()) => ops.iter().filter_map(|o| Op::from_json(o).ok()).collect(),
            Err(_) => Vec::new(),
        };
        let error = &answer["error"];
        let code = match &error["code"] {
            Value::String(c) => c.clone(),
            _ => format!("http_{}", status.as_u16()),
        };
        let message = match &error["message"] {
            Value::String(m) => m.clone(),
            _ => format!("the platform answered {}", status.as_u16()),
        };
        let mut error = Error::new(code)
            .with_status(error_status(status.as_u16()))
            .with_message(message)
            .with_ops(ops);
        error.0.from_platform = true;
        Err(error)
    }

    /// Checks a forwarded batch's signature and rewrites it (sections §8.4): the host's channel and ops to
    /// publish. `body` was read within the app's body limit.
    pub(crate) fn receive_batch(
        &self,
        signature: Option<&str>,
        body: &[u8],
    ) -> Result<(String, Vec<Op>)> {
        if !verify_signature(signature, body, &self.publish_keys, SystemTime::now()) {
            return Err(Error::new("invalid_signature")
                .with_status(401)
                .with_message(
                    "the batch isn't signed with a key of this remote, or the signature is too old",
                ));
        }
        let mut batch: Value =
            serde_json::from_slice(body).map_err(|_| invalid("the batch isn't JSON"))?;
        let mut take = |k: &str| batch.get_mut(k).map(Value::take).unwrap_or_default();
        let (Value::String(channel), Value::Array(ops)) = (take("channel"), take("ops")) else {
            return Err(invalid("a batch is { channel, ops, path? }"));
        };
        let channel = format!("{}/{channel}", self.ns);
        if !crate::stream::valid_channel(&channel) {
            return Err(invalid(&format!(
                "the channel {} is longer than 256 characters",
                quoted(&channel)
            )));
        }
        let path = match batch.get("path") {
            None => "/",
            Some(Value::String(p)) if is_platform_path(p) => p,
            Some(Value::String(p)) => return Err(not_a_platform_path(p)),
            Some(_) => return Err(invalid("a batch's path is a string")),
        };
        let ops = Rewriter::new(&*self.ns, path)
            .batch(ops)
            .map_err(|e| invalid(&format!("the batch's ops: {}", e.message())))?;
        let ops = serde_json::from_value(Value::Array(ops))
            .map_err(|e| invalid(&format!("the batch's ops: {e}")))?;
        Ok((channel, ops))
    }
}

/// A platform answer's JSON body, or `remote_failed`.
fn answer_json(res: &http::Response<Bytes>, what: &str) -> Result<Value> {
    // An app's own transport may have no limit.
    if res.body().len() > MAX_ANSWER_BYTES {
        return Err(failed(format!(
            "{what}: the answer is longer than {MAX_ANSWER_BYTES} bytes"
        )));
    }
    serde_json::from_slice(res.body())
        .map_err(|_| failed(format!("{what} answered something that isn't JSON")))
}

/// The status an event's error is answered with. Those about the event itself are the platform's; any other `4xx` is
/// `422`, since a client takes some of them to be about the host (`403` its session, `426` the app's version); the rest
/// is `502`.
fn error_status(status: u16) -> u16 {
    match status {
        400 | 404 | 409 | 422 | 429 | 503 => status,
        402..500 => 422,
        _ => 502,
    }
}

impl AppHandle {
    /// The registered remote an event belongs to (`ns/event`).
    pub(crate) fn remote_of(&self, event: &str) -> Option<&Remote> {
        if self.inner.remotes.is_empty() {
            return None;
        }
        let (ns, _) = event.split_once('/')?;
        self.inner.remotes.get(ns)
    }

    /// The remote whose publish endpoint `path` is (`{base}/_viewdat/remote/{ns}/publish`).
    pub(crate) fn remote_publish_route(&self, path: &str) -> Option<&Remote> {
        if self.inner.remotes.is_empty() {
            return None;
        }
        let rel = self.rel_path(path).ok()?;
        let ns = rel
            .strip_prefix("/_viewdat/remote/")?
            .strip_suffix("/publish")?;
        self.inner.remotes.get(ns)
    }
}
