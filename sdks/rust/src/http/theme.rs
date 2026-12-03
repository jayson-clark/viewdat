//! The theme endpoint (http.md §10): `GET {base}/_viewdat/themes/{id}`, public and immutable.

use super::headers::{etag_header, matches_etag};
use super::{Body, method_not_allowed, respond};
use crate::app::AppHandle;
use crate::catalog::Catalog;
use crate::client::ParsedClient;
use crate::encode::Mode;
use crate::error::{Error, Result};
use crate::util::percent_decode;
use bytes::Bytes;
use http::header::{CACHE_CONTROL, CONTENT_TYPE, ETAG, IF_NONE_MATCH, VARY};
use http::{HeaderMap, HeaderValue, Method, Response};
use serde_json::Value;

const CACHE: &str = "public, max-age=31536000, immutable";

/// `^[A-Za-z0-9._@-]{1,128}$` (protocol §2).
pub(crate) fn valid_theme_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'@' | b'-'))
}

impl AppHandle {
    /// What follows `/_viewdat/themes/` in the path, undecoded.
    pub(crate) fn theme_route(&self, path: &str) -> Option<String> {
        let rel = self.rel_path(path).ok()?;
        rel.strip_prefix("/_viewdat/themes/").map(str::to_owned)
    }

    /// The checks of http.md §10, in order: the first that fails answers.
    pub(crate) async fn handle_theme(
        &self,
        mut parts: http::request::Parts,
        rest: String,
        ae: Option<&str>,
    ) -> Result<Response<Body>> {
        // 1. No resolver: exactly like a path that doesn't exist, whatever the method.
        let Some(resolve) = self.inner.themes.as_ref() else {
            return Err(Error::not_found("no such path"));
        };
        // 2. The method.
        let head = parts.method == Method::HEAD;
        if parts.method != Method::GET && !head {
            return Err(method_not_allowed(&parts.method, "GET, HEAD"));
        }
        // 3. The id: one segment, decoded once, in the id's form; then the resolver.
        if rest.contains('/') {
            return Err(Error::not_found("no such path"));
        }
        let id = percent_decode(&rest);
        let unknown = || {
            Error::new("unknown_theme")
                .with_status(404)
                .with_message(format!("no theme \"{id}\""))
        };
        if !valid_theme_id(&id) {
            return Err(unknown());
        }
        let inm = parts
            .headers
            .get(IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        // The response is cached by id, so the resolver sees nothing else of the request.
        parts.headers = HeaderMap::new();
        let client = ParsedClient::from_headers(&parts.headers, &self.inner.catalog)?;
        let rel = self.rel_path(parts.uri.path())?.to_owned();
        let ctx = self.ctx_of(parts, rel, Vec::new(), client, None);
        let mut theme = resolve(ctx, id.clone()).await?.ok_or_else(unknown)?;
        // 4. Development checks it against the catalog.
        if self.inner.mode == Mode::Development {
            check_theme(&self.inner.catalog, &theme).map_err(|m| {
                Error::new("invalid_output")
                    .with_status(500)
                    .with_message(format!("theme \"{id}\": {m}"))
            })?;
        }
        canonical(&mut theme);
        let body = serde_json::to_string(&theme).expect("JSON serializes");
        let etag = etag_header(body.as_bytes());
        let mut h = respond::headers();
        h.insert(CACHE_CONTROL, HeaderValue::from_static(CACHE));
        h.insert(ETAG, etag.clone());
        h.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if matches_etag(inm.as_deref(), etag.to_str().unwrap_or_default()) {
            h.remove(CONTENT_TYPE);
            h.insert(
                respond::VIEWDAT_PROTOCOL,
                HeaderValue::from_static(crate::PROTOCOL_VERSION),
            );
            if self.inner.compress && cfg!(feature = "compression") {
                h.insert(VARY, HeaderValue::from_static("Accept-Encoding"));
            }
            return Ok(respond::build(304, h, Bytes::new()).map(Body::full));
        }
        Ok(self.respond(ae, 200, body, h, head).await.map(Body::full))
    }
}

/// Canonical encoding (protocol §15.2): an empty `tokens`, `dark`, or `fonts` is omitted.
fn canonical(theme: &mut Value) {
    if let Value::Object(m) = theme {
        for k in ["tokens", "dark", "fonts"] {
            if m.get(k)
                .and_then(Value::as_object)
                .is_some_and(|o| o.is_empty())
            {
                m.remove(k);
            }
        }
    }
}

/// Protocol §15.2: a group of `tokens` or `dark` must be one of the catalog other than `breakpoint`
/// (breakpoint widths are client configuration), a value in it a value of that group (whatever its
/// `since`), and a font file an absolute `https:` URL.
fn check_theme(catalog: &Catalog, theme: &Value) -> std::result::Result<(), String> {
    let Some(theme) = theme.as_object() else {
        return Err("a theme is a JSON object".into());
    };
    for part in ["tokens", "dark"] {
        let Some(groups) = theme.get(part) else {
            continue;
        };
        let groups = groups
            .as_object()
            .ok_or_else(|| format!("{part} must be an object"))?;
        for (group, values) in groups {
            if group == "breakpoint" {
                return Err(format!(
                    "{part}.breakpoint: a theme can't set breakpoints (widths are client configuration)"
                ));
            }
            if !catalog.has_token_group(group) {
                return Err(format!(
                    "{part}.{group} is not a token group of the catalog"
                ));
            }
            let values = values
                .as_object()
                .ok_or_else(|| format!("{part}.{group} must be an object"))?;
            for value in values.keys() {
                if catalog.token_since(group, value).is_none() {
                    return Err(format!(
                        "{part}.{group}.{value} is not a value of the group"
                    ));
                }
            }
        }
    }
    if let Some(fonts) = theme.get("fonts") {
        let fonts = fonts.as_object().ok_or("fonts must be an object")?;
        for (name, font) in fonts {
            let files = font
                .get("files")
                .and_then(Value::as_object)
                .ok_or_else(|| format!("fonts.{name}.files must be an object"))?;
            for (weight, url) in files {
                let ok = url.as_str().is_some_and(|u| {
                    u.strip_prefix("https://")
                        .is_some_and(|rest| !rest.is_empty() && !rest.starts_with('/'))
                        && !u.bytes().any(|c| c.is_ascii_whitespace())
                });
                if !ok {
                    return Err(format!(
                        "fonts.{name}.files.{weight} must be an absolute https: URL"
                    ));
                }
            }
        }
    }
    Ok(())
}
