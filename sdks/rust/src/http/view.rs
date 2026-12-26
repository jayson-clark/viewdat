//! Loading a view (http.md §3): routing, version-function ETags, rendering,
//! and the content-hash ETag.

use super::headers::{etag_header, matches_etag, view_headers};
use crate::app::{ALL_DIMENSIONS, AppHandle, Dimension, Route, ViewHeaders, find};
use crate::ctx::Ctx;
use crate::document::Document;
use crate::error::{Error, Result};
use crate::expand::{check_varies, expand_document};
use crate::http::request::User;
use crate::json::Writer;
use http::header::{self, CACHE_CONTROL, ETAG, HeaderMap, HeaderValue, VARY};

pub(crate) struct ViewResponse {
    /// 200, 204 (an empty view), or 304.
    pub(crate) status: u16,
    /// `None` for a progressive response without a version function.
    pub(crate) etag: Option<HeaderValue>,
    pub(crate) headers: ViewHeaders,
    pub(crate) body: Option<String>,
    /// A progressive response's parts (`body` is then line 1).
    pub(crate) parts: Option<crate::progressive::Progressive>,
}

impl ViewResponse {
    /// The response of a complete `body` (`None`: an empty view), or `304` when the client has it. `version` is the
    /// version function's tag, already compared; without one, the tag is the hash of the content.
    fn complete(
        body: Option<String>,
        version: Option<HeaderValue>,
        if_none_match: Option<&str>,
        headers: ViewHeaders,
    ) -> ViewResponse {
        let etag = match version {
            Some(tag) => tag,
            None => {
                let tag = etag_header(body.as_deref().unwrap_or_default().as_bytes());
                if matches_etag(if_none_match, tag.to_str().unwrap_or_default()) {
                    return ViewResponse::not_modified(tag, headers);
                }
                tag
            }
        };
        ViewResponse {
            status: if body.is_some() { 200 } else { 204 },
            etag: Some(etag),
            headers,
            body,
            parts: None,
        }
    }

    fn not_modified(etag: HeaderValue, headers: ViewHeaders) -> ViewResponse {
        ViewResponse {
            status: 304,
            etag: Some(etag),
            headers,
            body: None,
            parts: None,
        }
    }

    /// Its `Vary`, `Cache-Control`, and `ETag`.
    pub(crate) fn header_map(&self) -> HeaderMap {
        let mut h = super::respond::headers();
        h.insert(VARY, self.headers.vary.clone());
        if let Some(cache_control) = &self.headers.cache_control {
            h.insert(CACHE_CONTROL, cache_control.clone());
        }
        if let Some(etag) = &self.etag {
            h.insert(ETAG, etag.clone());
        }
        h
    }
}

impl AppHandle {
    /// The view path relative to the base path.
    pub(crate) fn rel_path<'a>(&self, path: &'a str) -> Result<&'a str> {
        let base = self.inner.base_path.as_str();
        if base.is_empty() {
            return Ok(path);
        }
        if path == base {
            return Ok("/");
        }
        match path.strip_prefix(base) {
            Some(rest) if rest.starts_with('/') => Ok(rest),
            _ => Err(Error::not_found(format!("{path} is outside {base}"))),
        }
    }

    /// The `ETag` of a version function's answer: the build, the version, the protocol, the path,
    /// and the value of each dimension the view varies on. The user's identity is part of it
    /// when `varies` includes `user` (the default), and is resolved only then.
    fn version_tag(&self, def: &Route, ctx: &Ctx, version: &str) -> Result<HeaderValue> {
        let c = ctx.client_info();
        let mut w = Writer::with_capacity(96);
        w.byte(b'[');
        w.str(&self.inner.build_id);
        w.byte(b',');
        w.str(version);
        w.byte(b',');
        w.str(&c.protocol);
        w.byte(b',');
        w.str(ctx.path());
        w.raw(",[");
        let opt = |w: &mut Writer, v: &Option<String>| match v {
            Some(s) => w.str(s),
            None => w.raw("null"),
        };
        for (i, k) in def
            .varies
            .as_deref()
            .unwrap_or(&ALL_DIMENSIONS)
            .iter()
            .enumerate()
        {
            if i > 0 {
                w.byte(b',');
            }
            match k {
                Dimension::Locale => opt(&mut w, &c.locale),
                Dimension::Timezone => opt(&mut w, &c.timezone),
                Dimension::Platform => opt(&mut w, &c.platform),
                Dimension::Catalog => w.u64(c.catalog_version as u64),
                Dimension::User => w.str(ctx.resolve_identity()?),
            }
        }
        w.raw("]]");
        Ok(etag_header(w.into_string().as_bytes()))
    }

    pub(crate) async fn run_view(
        &self,
        parts: http::request::Parts,
        user: User,
        force_validate: bool,
        progressive: bool,
    ) -> Result<ViewResponse> {
        let rel = self.rel_path(parts.uri.path())?;
        let Some((def, params)) = find(&self.inner.views, rel) else {
            return Err(Error::not_found(format!("no view at {rel}")));
        };
        let rel = rel.to_owned();
        let inm = parts.headers.get(header::IF_NONE_MATCH).cloned();
        let inm = inm.as_ref().and_then(|v| v.to_str().ok());
        let ctx = self.context(parts, rel, params, user, None).await?;
        let headers = def
            .headers
            .as_ref()
            .expect("views are registered with their headers");

        let mut version_tag = None;
        if let Some(version) = &def.version
            && let Some(v) = version(ctx.clone()).await?
        {
            let tag = self.version_tag(def, &ctx, &v)?;
            if matches_etag(inm, tag.to_str().unwrap_or_default()) {
                // The limits of remote sections aren't known without the render (http.md §3.1).
                let headers = match self.inner.remotes.is_empty() {
                    true => headers.clone(),
                    false => ViewHeaders {
                        cache_control: None,
                        ..view_headers(None, None)
                    },
                };
                return Ok(ViewResponse::not_modified(tag, headers));
            }
            version_tag = Some(tag);
        }

        // In development the render's reads are tracked, and checked against `varies` (http.md §7).
        let (rctx, reads) = ctx.tracked(&None, 0);
        let rendered = (def.render)(rctx).await?;
        check_varies(
            &format!("the view at {}", ctx.path()),
            def.varies.as_deref(),
            reads.as_deref(),
        )?;
        // The headers once the remote sections have rendered: no more shareable than what they
        // loaded (sections §8.1).
        let headers = || {
            ctx.remote_headers(def.varies.as_deref(), def.cache.as_deref())
                .unwrap_or_else(|| headers.clone())
        };
        let mut doc = rendered.unwrap_or_else(Document::empty);
        if doc.path.is_none() {
            doc.path = Some(ctx.path().to_owned());
        }
        let body = if progressive {
            match crate::progressive::render(self, doc, &ctx, force_validate).await? {
                (first, Some(parts)) => {
                    return Ok(ViewResponse {
                        status: 200,
                        etag: version_tag,
                        headers: headers(),
                        body: Some(first),
                        parts: Some(parts),
                    });
                }
                // Nothing deferred: plain JSON, with its content-hash ETag.
                (body, None) => body,
            }
        } else {
            let mut doc: Document =
                expand_document(doc, &ctx, self.inner.mode == crate::Mode::Development).await?;
            ctx.merge_remote(&mut doc);
            self.encoder_for(&ctx, force_validate).document(&doc)?
        };
        // An empty document with nothing else, at the request's path, has nothing to show: `204` (http.md §3.2).
        let body = Some(body).filter(|b| *b != empty_document(ctx.path()));
        Ok(ViewResponse::complete(body, version_tag, inm, headers()))
    }
}

/// The encoded empty document that has nothing else (protocol §2.1).
fn empty_document(path: &str) -> String {
    let mut w = Writer::with_capacity(path.len() + 48);
    w.raw("{\"viewdat\":");
    w.str(crate::PROTOCOL_VERSION);
    w.raw(",\"path\":");
    w.str(path);
    w.raw(",\"root\":null}");
    w.into_string()
}
