//! Building responses: JSON bodies with their headers, compression, and
//! the error envelope (http.md §6).

use super::headers::{BLOCKING_COMPRESS_BYTES, compress, pick_encoding_for};
use crate::app::AppHandle;
use crate::encode::{Encoder, Mode};
use crate::error::Error;
use bytes::Bytes;
use http::header::{
    CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, VARY,
};
use http::{Response, StatusCode};

/// `application/vnd.viewdat+json`.
pub const CONTENT_TYPE_JSON: &str = "application/vnd.viewdat+json";

const VIEWDAT_PROTOCOL: HeaderName = HeaderName::from_static("viewdat-protocol");
const PROTOCOL: HeaderValue = HeaderValue::from_static(crate::PROTOCOL_VERSION);
const JSON: HeaderValue = HeaderValue::from_static(CONTENT_TYPE_JSON);
pub(crate) const NO_STORE: HeaderValue = HeaderValue::from_static("no-store");
const VARY_ENCODING: HeaderValue = HeaderValue::from_static("Accept-Encoding");

/// Response headers with room for the usual few.
pub(crate) fn headers() -> HeaderMap {
    HeaderMap::with_capacity(6)
}

/// `Cache-Control: no-store`, the headers of an event or error response.
pub(crate) fn no_store() -> HeaderMap {
    let mut h = headers();
    h.insert(CACHE_CONTROL, NO_STORE);
    h
}

pub(crate) fn status_of(status: u16) -> StatusCode {
    StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

/// A response with `headers` and `Viewdat-Protocol`.
pub(crate) fn build(status: u16, mut headers: HeaderMap, body: Bytes) -> Response<Bytes> {
    headers.insert(VIEWDAT_PROTOCOL, PROTOCOL);
    let mut res = Response::new(body);
    *res.status_mut() = status_of(status);
    *res.headers_mut() = headers;
    res
}

/// Adds `Accept-Encoding` to `Vary` unless it is there.
fn vary_on_encoding(h: &mut HeaderMap) {
    let Some(v) = h.get(VARY) else {
        h.insert(VARY, VARY_ENCODING);
        return;
    };
    let text = v.to_str().unwrap_or("");
    if !text
        .split(',')
        .any(|x| x.trim().eq_ignore_ascii_case("accept-encoding"))
        && let Ok(v) = HeaderValue::from_str(&format!("{text}, Accept-Encoding"))
    {
        h.insert(VARY, v);
    }
}

/// [`compress`] off the async worker for bodies of [`BLOCKING_COMPRESS_BYTES`] or more.
async fn compress_async(body: Bytes, encoding: &'static str) -> Vec<u8> {
    if body.len() < BLOCKING_COMPRESS_BYTES {
        return compress(&body, encoding);
    }
    let b2 = body.clone();
    match tokio::task::spawn_blocking(move || compress(&b2, encoding)).await {
        Ok(b) => b,
        Err(e) => match e.try_into_panic() {
            Ok(p) => std::panic::resume_unwind(p),
            // The blocking pool is shutting down: compress here instead.
            Err(_) => compress(&body, encoding),
        },
    }
}

impl AppHandle {
    /// A complete JSON response, compressed when it is large enough and the client accepts it.
    /// Whenever compression is on, `Vary` includes `Accept-Encoding` (errors and event responses
    /// too). `h` are the response's own headers (`Cache-Control`, `ETag`, ...); the content type
    /// is added unless it is there.
    pub(crate) async fn respond(
        &self,
        accept_encoding: Option<&str>,
        status: u16,
        body: String,
        mut h: HeaderMap,
        head: bool,
    ) -> Response<Bytes> {
        h.entry(CONTENT_TYPE).or_insert(JSON);
        if self.inner.compress && cfg!(feature = "compression") {
            vary_on_encoding(&mut h);
        }
        if head {
            return build(status, h, Bytes::new());
        }
        let encoding = if self.inner.compress {
            pick_encoding_for(accept_encoding, body.len())
        } else {
            None
        };
        match encoding {
            None => build(status, h, Bytes::from(body)),
            Some(enc) => {
                h.insert(CONTENT_ENCODING, HeaderValue::from_static(enc));
                let packed = compress_async(Bytes::from(body), enc).await;
                build(status, h, Bytes::from(packed))
            }
        }
    }

    /// The error envelope response (http.md §6). A 5xx is logged with `what`
    /// (method, path, and event) and, in production, sent without its message.
    pub(crate) async fn error_response(
        &self,
        accept_encoding: Option<&str>,
        e: Error,
        head: bool,
        what: Option<&str>,
    ) -> Response<Bytes> {
        let body = self.error_json(&e, what);
        let mut h = no_store();
        for (k, v) in &e.0.headers {
            if let (Ok(k), Ok(v)) = (
                HeaderName::try_from(k.as_str()),
                HeaderValue::try_from(v.as_str()),
            ) {
                h.insert(k, v);
            }
        }
        self.respond(accept_encoding, e.0.status, body, h, head)
            .await
    }

    /// The error envelope's JSON; a 5xx is logged first with `what` (method, path, and event).
    pub(crate) fn error_json(&self, e: &Error, what: Option<&str>) -> String {
        if e.0.status >= 500 {
            let src =
                e.0.source
                    .as_ref()
                    .map(|s| format!(" ({s})"))
                    .unwrap_or_default();
            let at = what.map(|w| format!("{w}: ")).unwrap_or_default();
            let said = |s: &str| {
                if e.0.from_platform {
                    crate::util::quoted(s)
                } else {
                    s.to_owned()
                }
            };
            self.inner.logger.error(&format!(
                "{at}{} {}: {}{src}",
                e.0.status,
                said(&e.0.code),
                said(e.message())
            ));
        }
        error_body(e, self.inner.mode == Mode::Development)
    }
}

pub(crate) fn error_body(e: &Error, dev: bool) -> String {
    // A 5xx message can leak internals (exception text, hosts,
    // secrets), so production sends only the code; the message is logged.
    let mut w = crate::json::Writer::with_capacity(128);
    w.raw("{\"error\":{\"code\":");
    w.str(&e.0.code);
    if dev || e.0.status < 500 {
        w.raw(",\"message\":");
        w.str(e.message());
    }
    w.byte(b'}');
    let ops = match &e.0.encoded_ops {
        Some(enc) => Some(enc.clone()),
        // Canonical form, with no catalog; malformed recovery ops are dropped.
        None if !e.0.ops.is_empty() => Encoder::new().ops(&e.0.ops).ok(),
        None => None,
    };
    if let Some(ops) = ops.filter(|o| o != "[]") {
        w.raw(",\"ops\":");
        w.raw(&ops);
    }
    w.byte(b'}');
    w.into_string()
}
