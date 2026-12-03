//! The section manifest and preview endpoints (sections §6): off by default, authorized.

use crate::app::AppHandle;
use crate::document::Document;
use crate::error::{Error, Result};
use crate::http::respond;
use crate::http::{Body, check_body_size, check_event_headers, method_not_allowed};
use crate::json::jcs;
use crate::node::Node;
use crate::util::percent_decode;
use bytes::Bytes;
use http::{Method, Response};
use serde_json::{Map, Value, json};

pub(crate) enum SectionsRoute {
    /// `/_viewdat/sections`.
    Manifest,
    /// `/_viewdat/sections/{name}/preview`.
    Preview(String),
    /// `/_viewdat/preview`: the whole-document preview (sections §6.3).
    Document,
    /// Any other path under `/_viewdat/sections/`.
    Other,
}

impl AppHandle {
    /// The sections as the manifest JSON of sections §6.1, `{"sections":{name:{"meta"?,"params"}}}`:
    /// compact, with the keys of every object sorted, so the same sections always give the same
    /// bytes. `params` is the JSON Schema `schemars` derives for a section registered with
    /// [`SectionParams`](crate::SectionParams) (with the `schema` feature), and `{"type":"object"}` otherwise.
    /// The `sections_manifest` example prints it for `viewdat sections export`-style tooling.
    pub fn sections_manifest(&self) -> String {
        let mut sections = Map::new();
        for (name, def) in &self.inner.sections {
            let mut entry = Map::new();
            entry.insert(
                "params".into(),
                def.schema
                    .clone()
                    .unwrap_or_else(|| json!({ "type": "object" })),
            );
            if let Some(meta) = &def.meta {
                entry.insert("meta".into(), meta.clone());
            }
            sections.insert(name.clone(), Value::Object(entry));
        }
        jcs(&json!({ "sections": sections }))
    }

    pub(crate) fn sections_route(&self, path: &str) -> Option<SectionsRoute> {
        let rel = self.rel_path(path).ok()?;
        if rel == "/_viewdat/preview" {
            return Some(SectionsRoute::Document);
        }
        if rel == "/_viewdat/sections" {
            return Some(SectionsRoute::Manifest);
        }
        let rest = rel.strip_prefix("/_viewdat/sections/")?;
        Some(match rest.strip_suffix("/preview") {
            Some(name) if !name.is_empty() && !name.contains('/') => {
                SectionsRoute::Preview(percent_decode(name))
            }
            _ => SectionsRoute::Other,
        })
    }

    /// The checks of sections §6.2, in order: the first that fails answers.
    pub(crate) async fn handle_sections(
        &self,
        parts: http::request::Parts,
        body: Bytes,
        route: SectionsRoute,
        ae: Option<&str>,
    ) -> Result<Response<Body>> {
        // 1. Disabled: exactly like a path that doesn't exist, whatever the method and headers.
        let Some(authorize) = self.inner.sections_api.as_ref() else {
            return Err(Error::not_found("no such path"));
        };
        let (want, allow) = match &route {
            SectionsRoute::Manifest => (Method::GET, "GET"),
            SectionsRoute::Preview(_) | SectionsRoute::Document => (Method::POST, "POST"),
            SectionsRoute::Other => return Err(Error::not_found("no such path")),
        };
        // 2. The method.
        if parts.method != want {
            return Err(method_not_allowed(&parts.method, allow));
        }
        // 3. The app's authentication, then 4. `authorize`.
        let rel = self.rel_path(parts.uri.path())?.to_owned();
        let headers = parts.headers.clone();
        let ctx = self.context(parts, rel, Vec::new(), None, None).await?;
        if !authorize(ctx.clone()).await? {
            return Err(Error::forbidden().with_message("not authorized for the section endpoints"));
        }
        if matches!(route, SectionsRoute::Document) {
            check_event_headers(&headers)?;
            check_body_size(&headers, &body, self.inner.max_body)?;
            let doc = parse_document_body(&body)?;
            // `$src` in every mode, and no sealing: no event is ever posted from a preview.
            let doc = crate::expand::expand_document(doc, &ctx, true).await?;
            let json = self
                .encoder(ctx.client_info(), false)
                .preview()
                .document(&doc)?;
            let mut h = respond::no_store();
            h.insert(
                http::header::CONTENT_TYPE,
                http::HeaderValue::from_static("application/json"),
            );
            let res = self
                .respond(ae, 200, format!("{{\"document\":{json}}}"), h, false)
                .await;
            return Ok(res.map(Body::full));
        }
        let SectionsRoute::Preview(name) = route else {
            let mut h = respond::no_store();
            h.insert(
                http::header::CONTENT_TYPE,
                http::HeaderValue::from_static("application/json"),
            );
            let res = self
                .respond(ae, 200, self.sections_manifest(), h, false)
                .await;
            return Ok(res.map(Body::full));
        };
        // 5. The envelope of an event request.
        check_event_headers(&headers)?;
        check_body_size(&headers, &body, self.inner.max_body)?;
        let params = parse_preview_body(&body)?;
        // 6. The section, 7. its params, then the render, expanded like a reference in a served document.
        if !self.inner.sections.contains_key(&name) {
            return Err(Error::not_found(format!("no section \"{name}\"")));
        }
        let r = crate::node::section(name, params);
        let node = crate::expand::expand_ref(r, 1, None, ctx.clone(), true, None).await;
        let node = match node {
            Ok(Some(n)) => n,
            Ok(None) => {
                return Err(Error::new("render_failed")
                    .with_message("the section's root failed and has no fallback"));
            }
            Err(e) if e.code() == "invalid_params" => return Err(e.with_status(400)),
            Err(e) => return Err(e),
        };
        // No event is ever posted from a preview: sealed actions are keep their plain `args`.
        let json = self
            .encoder(ctx.client_info(), false)
            .preview()
            .node(&Node::Element(node))?
            .ok_or_else(|| {
                Error::new("upgrade_required")
                    .with_status(426)
                    .with_message("the section's output isn't available at the client's catalog")
            })?;
        let res = self
            .respond(
                ae,
                200,
                format!("{{\"node\":{json}}}"),
                respond::no_store(),
                false,
            )
            .await;
        Ok(res.map(Body::full))
    }
}

/// `{ "params"?: object }`.
fn parse_preview_body(body: &[u8]) -> Result<Map<String, Value>> {
    let bad = || Error::bad_request("invalid_request", "expected { params?: object }");
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(mut m)) => match m.remove("params") {
            None => Ok(Map::new()),
            Some(Value::Object(p)) => Ok(p),
            Some(_) => Err(bad()),
        },
        _ => Err(bad()),
    }
}

/// `{ "document": <source document> }` (sections §6.3): an object `document` and no other member,
/// with a `path` that starts with `/` and a `root` that is a node, a section reference, or `null`
/// (an empty document).
fn parse_document_body(body: &[u8]) -> Result<Document> {
    let bad = |what: &str| {
        Error::bad_request(
            "invalid_request",
            format!("expected {{ document }}: {what}"),
        )
    };
    let Ok(Value::Object(mut m)) = serde_json::from_slice::<Value>(body) else {
        return Err(bad("the body is not a JSON object"));
    };
    let doc = m.remove("document").filter(Value::is_object);
    let (true, Some(doc)) = (m.is_empty(), doc) else {
        return Err(bad("an object `document` and nothing else"));
    };
    if !doc["path"].as_str().is_some_and(|p| p.starts_with('/')) {
        return Err(bad("document.path must be a string starting with \"/\""));
    }
    let root = &doc["root"];
    if !(root.is_null() && doc.get("root").is_some()
        || root["type"].is_string()
        || root["section"].is_string())
    {
        return Err(bad(
            "document.root must be a node, a section reference, or null",
        ));
    }
    Document::from_json(&doc).map_err(|e| Error::bad_request("invalid_request", e.to_string()))
}
