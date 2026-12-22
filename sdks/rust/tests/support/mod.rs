#![allow(dead_code)]

#[cfg(feature = "schema")]
pub mod http_app;
#[cfg(feature = "remote")]
pub mod remote;
pub mod shop;
pub mod streaming;

use bytes::Bytes;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use viewdat::http::Body;
use viewdat::{App, AppHandle, Catalog, Ctx, Document, Element, Error, Logger, Mode, Route, node};

/// The repository root (the fixtures live in spec/conformance).
pub fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// `AppHandle::handle` with the body collected (every test response here is complete or ends).
#[allow(async_fn_in_trait)]
pub trait HandleBytes {
    async fn handle_bytes(&self, req: http::Request<Bytes>) -> http::Response<Bytes>;
}

impl HandleBytes for AppHandle {
    async fn handle_bytes(&self, req: http::Request<Bytes>) -> http::Response<Bytes> {
        let (parts, body) = self.handle(req).await.into_parts();
        http::Response::from_parts(parts, body.collect_bytes().await)
    }
}

/// An empty view to hang events on: `.view("/cart", blank().event("cart.x", handler))`.
pub fn blank() -> Route {
    Route::new(|_ctx: Ctx| async { None::<Document> })
}

/// The test catalog (sdks/typescript/test/shop.ts exported to JSON).
pub fn shop_catalog() -> Catalog {
    Catalog::from_file(
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/shop.catalog.json"),
    )
    .unwrap()
}

/// Whether the conformance fixtures are there (the crate is in the repository).
/// Conformance tests return early (pass) without them, after a note on stderr.
pub fn has_spec() -> bool {
    let ok = repo().join("spec/conformance/fixtures").is_dir();
    if !ok {
        eprintln!(
            "skipping: spec/conformance isn't next to the crate (run the tests from the repository)"
        );
    }
    ok
}

/// Every fixture of a kind, by file stem, in name order. Empty (with a note)
/// outside the repository, where `spec/` isn't next to the crate: callers skip.
pub fn fixtures(kind: &str) -> Vec<(String, Value)> {
    let dir = repo().join("spec/conformance/fixtures").join(kind);
    if !dir.is_dir() {
        eprintln!(
            "skipping the {kind} conformance fixtures: {} doesn't exist (run the tests from the repository)",
            dir.display()
        );
        return Vec::new();
    }
    let mut out: Vec<(String, Value)> = std::fs::read_dir(&dir)
        .unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .flat_map(|p| {
            let name = p.file_stem().unwrap().to_string_lossy().into_owned();
            let v: Value = parse_fixture(&std::fs::read_to_string(&p).unwrap());
            // A file holds one fixture or an array of them.
            match v {
                Value::Array(list) => list
                    .into_iter()
                    .enumerate()
                    .map(|(i, f)| (format!("{name}#{i}"), f))
                    .collect::<Vec<_>>(),
                one => vec![(name, one)],
            }
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// A logger that records lines.
#[derive(Clone, Default)]
pub struct Lines(pub Arc<Mutex<Vec<String>>>);

impl Lines {
    pub fn all(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }
    pub fn joined(&self) -> String {
        self.all().join("\n")
    }
}

impl Logger for Lines {
    fn warn(&self, m: &str) {
        self.0.lock().unwrap().push(format!("warn: {m}"));
    }
    fn error(&self, m: &str) {
        self.0.lock().unwrap().push(format!("error: {m}"));
    }
}

/// An app whose user is the `Authorization` header (`u1` without one; `nobody` is refused), and its log.
pub fn base(mode: Mode) -> (App, Lines) {
    let lines = Lines::default();
    let app = App::new(shop_catalog())
        .mode(mode)
        .logger(lines.clone())
        .auth(|ctx: Ctx| async move {
            match ctx.header("authorization") {
                Some("nobody") => Err(Error::unauthorized()),
                Some(u) => Ok(u.to_owned()),
                None => Ok("u1".to_owned()),
            }
        });
    (app, lines)
}

pub fn text(t: &str) -> Element {
    node("Text").with_prop("text", t)
}

pub fn get(path: &str, headers: &[(&str, &str)]) -> http::Request<Bytes> {
    request("GET", path, headers, Bytes::new())
}

pub fn post(path: &str, headers: &[(&str, &str)], body: impl Into<Bytes>) -> http::Request<Bytes> {
    request("POST", path, headers, body.into())
}

fn request(
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Bytes,
) -> http::Request<Bytes> {
    let req = http::Request::builder().method(method).uri(path);
    let req = headers.iter().fold(req, |r, (k, v)| r.header(*k, *v));
    req.body(body).unwrap()
}

/// A response that isn't a stream, with its body.
pub fn whole(res: http::Response<Body>) -> http::Response<Bytes> {
    res.map(|b| b.into_bytes().expect("a complete body"))
}

pub fn json_of(res: &http::Response<Bytes>) -> Value {
    serde_json::from_slice(res.body())
        .unwrap_or_else(|e| panic!("{e}: {:?}", String::from_utf8_lossy(res.body())))
}

pub fn header<'a, B>(res: &'a http::Response<B>, name: &str) -> Option<&'a str> {
    res.headers().get(name).map(|v| v.to_str().unwrap())
}

/// Waits for what a task of its own does.
pub async fn eventually<F: Future<Output = bool>>(what: &str, mut done: impl FnMut() -> F) {
    for _ in 0..1000 {
        if done().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("timed out waiting for: {what}");
}

/// Parses a fixture file. A Rust `String` can't hold a lone surrogate, so the escape of one
/// (`"\ud800"`, which JSON allows and the sealed-args fixtures use) is read as U+FFFD. The
/// runners skip the fixture requests that exist to test one: a lone surrogate can't reach
/// this SDK (protocol §7.3.1: it MAY be rejected as `invalid_request`, and can't be encoded).
fn parse_fixture(text: &str) -> Value {
    if let Ok(v) = serde_json::from_str(text) {
        return v;
    }
    let b = text.as_bytes();
    let hex = |i: usize| -> Option<u32> {
        let s = text.get(i..i + 4)?;
        u32::from_str_radix(s, 16)
            .ok()
            .filter(|_| s.bytes().all(|c| c.is_ascii_hexdigit()))
    };
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    let mut last = 0;
    while i < b.len() {
        if b[i] != b'\\' {
            i += 1;
            continue;
        }
        if b.get(i + 1) == Some(&b'u')
            && let Some(u) = hex(i + 2)
            && (0xD800..0xE000).contains(&u)
        {
            let next = (b.get(i + 6) == Some(&b'\\') && b.get(i + 7) == Some(&b'u'))
                .then(|| hex(i + 8))
                .flatten();
            if u < 0xDC00 && next.is_some_and(|n| (0xDC00..0xE000).contains(&n)) {
                i += 12; // a valid pair
                continue;
            }
            out.push_str(&text[last..i]);
            out.push_str("\\ufffd");
            i += 6;
            last = i;
            continue;
        }
        i += 2;
    }
    out.push_str(&text[last..]);
    serde_json::from_str(&out).expect("a fixture file is JSON")
}
