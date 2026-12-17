//! Loading a view (http.md §3): routing, version-function ETags, rendering,
//! and the content-hash ETag.

use super::headers::{etag_header, matches_etag};
use crate::app::{ALL_DIMENSIONS, AppHandle, Dimension, Route, find};
use crate::ctx::Ctx;
use crate::document::Document;
use crate::error::{Error, Result};
use crate::expand::{check_varies, expand_document};
use crate::http::request::User;
use crate::json::Writer;
use http::{HeaderValue, header};

pub(crate) struct ViewResponse {
    /// 200, 204 (an empty view), or 304.
    pub(crate) status: u16,
    /// `None` for a progressive response without a version function.
    pub(crate) etag: Option<HeaderValue>,
    pub(crate) vary: HeaderValue,
    pub(crate) cache_control: HeaderValue,
    pub(crate) body: Option<String>,
    /// A progressive response's parts (`body` is then line 1).
    pub(crate) parts: Option<crate::progressive::Progressive>,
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
        let base = (headers.vary.clone(), headers.cache_control.clone());
        let not_modified = |etag: HeaderValue, h: &(HeaderValue, HeaderValue)| ViewResponse {
            status: 304,
            etag: Some(etag),
            vary: h.0.clone(),
            cache_control: h.1.clone(),
            body: None,
            parts: None,
        };

        let mut version_tag = None;
        if let Some(version) = &def.version
            && let Some(v) = version(ctx.clone()).await?
        {
            let tag = self.version_tag(def, &ctx, &v)?;
            if matches_etag(inm, tag.to_str().unwrap_or_default()) {
                return Ok(not_modified(tag, &base));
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
        // Nothing to show (http.md §3.2): the ETag is that of the empty output, and a progressive
        // request has nothing to stream.
        let empty = |version_tag: Option<HeaderValue>,
                     h: &(HeaderValue, HeaderValue)|
         -> Result<ViewResponse> {
            let etag = match version_tag {
                Some(t) => t,
                None => {
                    let t = etag_header(b"");
                    if matches_etag(inm, t.to_str().unwrap_or_default()) {
                        return Ok(not_modified(t, h));
                    }
                    t
                }
            };
            Ok(ViewResponse {
                status: 204,
                etag: Some(etag),
                vary: h.0.clone(),
                cache_control: h.1.clone(),
                body: None,
                parts: None,
            })
        };
        // The headers once the remote sections have rendered: no more shareable than what they
        // loaded (sections §8.1).
        let after = || -> (HeaderValue, HeaderValue) {
            #[cfg(feature = "remote")]
            if let Some(h) = ctx
                .remote
                .headers(def.varies.as_deref(), def.cache.as_deref())
            {
                return (h.vary, h.cache_control);
            }
            base.clone()
        };
        let Some(mut doc) = rendered else {
            return Err(Error::not_found(format!("no view at {}", ctx.path())));
        };
        if doc.path.is_none() {
            doc.path = Some(ctx.path().to_owned());
        }
        let body = if progressive {
            match crate::progressive::render(self, doc, &ctx, force_validate).await? {
                (first, Some(parts)) => {
                    let (vary, cache_control) = after();
                    return Ok(ViewResponse {
                        status: 200,
                        etag: version_tag,
                        vary,
                        cache_control,
                        body: Some(first),
                        parts: Some(parts),
                    });
                }
                // Nothing deferred: plain JSON, with its content-hash ETag.
                (body, None) => body,
            }
        } else {
            #[cfg_attr(not(feature = "remote"), allow(unused_mut))]
            let mut doc: Document =
                expand_document(doc, &ctx, self.inner.mode == crate::Mode::Development).await?;
            #[cfg(feature = "remote")]
            ctx.remote.merge_into(&mut doc);
            self.encoder_for(&ctx, force_validate).document(&doc)?
        };
        let h = after();
        // An empty document with nothing else, at the request's path, is the same 204 (http.md §3.2).
        if body == empty_document(ctx.path()) {
            return empty(version_tag, &h);
        }
        let etag = match version_tag {
            Some(t) => t,
            None => {
                let t = etag_header(body.as_bytes());
                if matches_etag(inm, t.to_str().unwrap_or_default()) {
                    return Ok(not_modified(t, &h));
                }
                t
            }
        };
        let (vary, cache_control) = h;
        Ok(ViewResponse {
            status: 200,
            etag: Some(etag),
            vary,
            cache_control,
            body: Some(body),
            parts: None,
        })
    }
}

/// The encoded empty document that has nothing else (protocol §2.1): `204 No Content` (http.md §3.2).
fn empty_document(path: &str) -> String {
    let mut w = Writer::with_capacity(path.len() + 48);
    w.raw("{\"viewdat\":");
    w.str(crate::PROTOCOL_VERSION);
    w.raw(",\"path\":");
    w.str(path);
    w.raw(",\"root\":null}");
    w.into_string()
}
