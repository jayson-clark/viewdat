//! Reading requests: event envelopes (http.md §4), content negotiation, query strings.

use crate::error::{Error, Result};
use crate::util::decode;
use http::{HeaderMap, Method, header};
use serde_json::Value;

/// The user a test or an embedding supplies instead of running the auth hook.
pub(crate) type User = Option<std::sync::Arc<dyn crate::user::ErasedUser>>;

/// Event request body (http.md §4).
pub(crate) struct EventRequest {
    pub(crate) event: String,
    pub(crate) args: Value,
    pub(crate) state: Value,
    pub(crate) section_id: Option<String>,
    /// The request's `sealed`, in place of `args`.
    #[cfg_attr(not(feature = "sealing"), allow(dead_code))]
    pub(crate) sealed: Option<String>,
}

pub(crate) fn method_not_allowed(method: &Method, allow: &'static str) -> Error {
    Error::new("method_not_allowed")
        .with_status(405)
        .with_message(format!("{method} isn't allowed here; use {allow}"))
        .with_header("Allow", allow)
}

pub(crate) fn check_body_size(headers: &HeaderMap, body: &[u8], max: usize) -> Result<()> {
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok());
    if body.len() > max || declared.is_some_and(|n| n > max) {
        return Err(payload_too_large(max));
    }
    Ok(())
}

pub(crate) fn payload_too_large(max: usize) -> Error {
    Error::new("payload_too_large")
        .with_status(413)
        .with_message(format!("event request bodies are limited to {max} bytes"))
}

/// The checks an event request must pass before its body is read:
/// `Viewdat-Protocol` present (400 `missing_protocol`, a CSRF defense) and a
/// JSON content type (415).
pub(crate) fn check_event_headers(h: &HeaderMap) -> Result<()> {
    if h.get("viewdat-protocol").is_none_or(|v| v.is_empty()) {
        return Err(Error::bad_request(
            "missing_protocol",
            "event requests must send Viewdat-Protocol (CSRF protection)",
        ));
    }
    let ct = h
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !is_json(ct) {
        return Err(Error::new("unsupported_media_type")
            .with_status(415)
            .with_message("event requests must be application/json"));
    }
    Ok(())
}

fn is_json(content_type: &str) -> bool {
    let ct = content_type.trim_start().as_bytes();
    let p = b"application/json";
    ct.len() >= p.len()
        && ct[..p.len()].eq_ignore_ascii_case(p)
        && ct
            .get(p.len())
            .is_none_or(|c| !c.is_ascii_alphanumeric() && *c != b'_')
}

pub(crate) fn parse_event_request(body: &[u8]) -> Result<EventRequest> {
    let v: Value = serde_json::from_slice(body)
        .map_err(|_| Error::bad_request("invalid_request", "the request body is not JSON"))?;
    let bad = || {
        Error::bad_request(
            "invalid_request",
            "expected { event, args?, state?, sectionId?, sealed? }",
        )
    };
    let Value::Object(mut m) = v else {
        return Err(bad());
    };
    let event = match m.remove("event") {
        Some(Value::String(s)) if !s.is_empty() => s,
        _ => return Err(bad()),
    };
    let obj = |v: Option<Value>| match v {
        None => Ok(Value::Object(Default::default())),
        Some(v @ Value::Object(_)) => Ok(v),
        Some(_) => Err(bad()),
    };
    let args = obj(m.remove("args"))?;
    let state = obj(m.remove("state"))?;
    let string = |v: Option<Value>| match v {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(bad()),
    };
    let section_id = string(m.remove("sectionId"))?;
    let sealed = string(m.remove("sealed"))?;
    Ok(EventRequest {
        event,
        args,
        state,
        section_id,
        sealed,
    })
}

/// Parses `a=1&b=x+y` like URLSearchParams.
pub(crate) fn parse_query(q: &str) -> Vec<(String, String)> {
    q.split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (decode(k, true), decode(v, true))
        })
        .collect()
}

/// A query parameter's raw (still percent-encoded) value; the first one wins.
pub(crate) fn raw_query_param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    query
        .split('&')
        .find_map(|pair| match pair.split_once('=') {
            Some((k, v)) if k == name => Some(v),
            None if pair == name => Some(""),
            _ => None,
        })
}
