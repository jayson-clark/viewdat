//! Forwarding a platform's published batches to its hosts (sections §8.4).

use super::failed;
use super::signature::{PUBLISH_KEY, sign_batch};
use super::transport::{DEFAULT_TIMEOUT, RemoteTransport, send};
use crate::app::AppHandle;
use crate::error::{Error, Result};
use crate::ops::Op;
use crate::seal::check_key;
use crate::util::quoted;
use bytes::Bytes;
use futures::FutureExt;
use http::header::CONTENT_TYPE;
use http::{HeaderMap, Method};
use serde_json::Value;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

/// A forward target's platform path for a channel.
type PathFn = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// A host that shows this app's views as remote sections: [`App::forward_publishes`](crate::App::forward_publishes)
/// posts each batch published on a channel it takes there, signed (sections §8.4).
///
/// ```
/// # use viewdat::ForwardTarget;
/// let shop = ForwardTarget::new("https://shop.example.com/ui/_viewdat/remote/acme/publish", "k1", "the-secret-0123456789abcdef0123456789")
///     .channels(["menu:*"])
///     .path(|channel: &str| format!("/menu/{}", &channel[5..]));
/// # let _ = shop;
/// ```
#[derive(Clone)]
#[must_use]
pub struct ForwardTarget {
    url: Arc<str>,
    kid: Arc<str>,
    secret: Arc<str>,
    channels: Option<Arc<[String]>>,
    path: Option<PathFn>,
    timeout: Duration,
    transport: Option<Arc<dyn RemoteTransport>>,
}

impl std::fmt::Debug for ForwardTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ForwardTarget")
            .field("url", &self.url)
            .field("kid", &self.kid)
            .field("channels", &self.channels)
            .finish_non_exhaustive()
    }
}

impl ForwardTarget {
    /// The host's publish endpoint (`{host base URL}/_viewdat/remote/{ns}/publish`), and the key to sign with
    /// (the host lists it in the remote's `publish_keys`): a `kid` of 1 to 32 characters from `A-Za-z0-9_-`, and a
    /// secret of at least 32 bytes (UTF-8) of high-entropy text.
    ///
    /// # Panics
    /// On a malformed `kid`, or a short secret.
    pub fn new(url: impl Into<String>, kid: impl Into<String>, secret: impl Into<String>) -> Self {
        let (kid, secret) = (kid.into(), secret.into());
        if let Err(e) = check_key(PUBLISH_KEY, &kid, &secret) {
            panic!("viewdat: {e}");
        }
        ForwardTarget {
            url: url.into().into(),
            kid: kid.into(),
            secret: secret.into(),
            channels: None,
            path: None,
            timeout: DEFAULT_TIMEOUT,
            transport: None,
        }
    }

    /// Which channels to forward: names, or prefixes ending in `*`. Default: every channel.
    pub fn channels<S: Into<String>>(mut self, channels: impl IntoIterator<Item = S>) -> Self {
        self.channels = Some(channels.into_iter().map(Into::into).collect());
        self
    }

    /// The platform path actions in a forwarded batch of `channel` post to. Default: `/`.
    pub fn path(mut self, path: impl Fn(&str) -> String + Send + Sync + 'static) -> Self {
        self.path = Some(Arc::new(path));
        self
    }

    /// How long a post to the host may take. Default 10 s.
    pub fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// The transport of posts to the host (a proxy, another client, tests). Default: a `reqwest` client.
    pub fn transport(mut self, transport: impl RemoteTransport) -> Self {
        self.transport = Some(Arc::new(transport));
        self
    }

    /// Whether the target takes `channel`: listed by name, or by a prefix ending in `*`.
    pub(crate) fn takes(&self, channel: &str) -> bool {
        let Some(list) = &self.channels else {
            return true;
        };
        list.iter().any(|p| match p.strip_suffix('*') {
            Some(prefix) => channel.starts_with(prefix),
            None => p == channel,
        })
    }
}

impl AppHandle {
    /// The targets of a batch published on `channel`.
    pub(crate) fn forward_targets(&self, channel: &str) -> Vec<ForwardTarget> {
        self.inner
            .forward_publishes
            .iter()
            .filter(|t| t.takes(channel))
            .cloned()
            .collect()
    }

    /// Posts a published batch, signed, to each host that shows this app's views as remote sections (sections
    /// §8.4), in a task of its own: hosts that are slow to answer mustn't hold up `publish`. The batch is
    /// expanded once with a context that has no user, encoded for this app's own catalog version. A host gets a
    /// channel's batches one at a time, in the order they were published; the time a batch waits counts toward its
    /// timeout. Failures (here or at a host) are logged; the publish itself has already happened.
    pub(crate) fn forward_batch(&self, channel: String, ops: Vec<Op>, targets: Vec<ForwardTarget>) {
        let published = tokio::time::Instant::now();
        let (app, channel): (_, Arc<str>) = (self.clone(), channel.into());
        let encoded = {
            let (app, channel) = (app.clone(), channel.clone());
            async move { app.encode_forward(&channel, ops).await }
                .boxed()
                .shared()
        };
        for t in targets {
            let key = (t.url.to_string(), channel.to_string());
            // Closed (by dropping `done`) once this batch was posted: the next one waits for it.
            let (done, posted) = tokio::sync::watch::channel(());
            let before = crate::util::lock(&app.inner.forwards).insert(key.clone(), posted);
            let (app, channel, encoded) = (app.clone(), channel.clone(), encoded.clone());
            tokio::spawn(async move {
                if let Some(mut before) = before {
                    while before.changed().await.is_ok() {}
                }
                if let Some(ops) = encoded.await {
                    let left = t.timeout.saturating_sub(published.elapsed());
                    app.post_batch(&channel, &ops, &t, left).await;
                }
                let mut forwards = crate::util::lock(&app.inner.forwards);
                if forwards
                    .get(&key)
                    .is_some_and(|last| last.same_channel(&done.subscribe()))
                {
                    forwards.remove(&key);
                }
            });
        }
    }

    /// A batch's ops as every host gets them; `None` (logged) when they don't render.
    async fn encode_forward(&self, channel: &str, ops: Vec<Op>) -> Option<Arc<str>> {
        let encoded = async {
            let base = &self.inner.base_path;
            let parts = http::Request::builder()
                .uri(format!("{base}/"))
                .body(())
                .map_err(|e| Error::internal(e.to_string()))?
                .into_parts()
                .0;
            let client =
                crate::client::ParsedClient::from_headers(&HeaderMap::new(), &self.inner.catalog)?;
            let label = format!("forwarding a batch of {}", quoted(channel));
            let ctx = self
                .ctx_of(parts, "/".into(), Vec::new(), client, None)
                .for_batch(label.into(), None);
            let ops = crate::expand::expand_ops(ops, &ctx).await?;
            self.batch_encoder(ctx.client_info()).ops(&ops)
        };
        match caught(encoded).await {
            Ok(e) => Some(e.into()),
            Err(e) => {
                self.inner.logger.error(&format!(
                    "forwarding a batch of {} failed: {e}",
                    quoted(channel)
                ));
                None
            }
        }
    }

    /// Posts an encoded batch to one host within `left`.
    async fn post_batch(&self, channel: &str, ops: &str, t: &ForwardTarget, left: Duration) {
        let posted = async {
            if left.is_zero() {
                let what = "it waited too long behind the channel's earlier batches";
                return Err(failed(what));
            }
            let path = match &t.path {
                Some(path) => path(channel),
                None => "/".to_owned(),
            };
            let body = format!(
                "{{\"channel\":{},\"ops\":{ops},\"path\":{}}}",
                Value::from(channel),
                Value::from(path)
            );
            let sig = sign_batch(body.as_bytes(), &t.kid, &t.secret, SystemTime::now());
            let req = http::Request::builder()
                .method(Method::POST)
                .uri(&*t.url)
                .header(CONTENT_TYPE, "application/json")
                .header("viewdat-signature", sig)
                .body(Bytes::from(body))
                .map_err(|e| failed(format!("{} isn't a URL: {e}", t.url)))?;
            send(t.transport.as_ref(), left, req).await
        };
        let logger = &self.inner.logger;
        match caught(posted).await {
            Ok(r) if r.status().is_success() => {}
            Ok(r) => logger.error(&format!(
                "forwarding a batch of {} to {}: {}",
                quoted(channel),
                t.url,
                r.status().as_u16()
            )),
            Err(e) => logger.error(&format!(
                "forwarding a batch of {} to {} failed: {}",
                quoted(channel),
                t.url,
                e.message()
            )),
        }
    }
}

/// `f`, with a panic (in a section, a `path`, or a transport) as its error: nothing else would report it.
async fn caught<T>(f: impl Future<Output = Result<T>>) -> Result<T> {
    let done = AssertUnwindSafe(f).catch_unwind().await;
    done.unwrap_or_else(|_| Err(Error::internal("it panicked")))
}

/// The last forward of each host and channel, while it runs.
pub(crate) type Forwards =
    std::collections::HashMap<(String, String), tokio::sync::watch::Receiver<()>>;
