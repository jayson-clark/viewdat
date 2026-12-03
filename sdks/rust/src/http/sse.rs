//! `GET /_viewdat/stream` (streaming §2.2): opening a live connection.

use super::{Body, accepts_gzip, raw_query_param, respond};
use crate::app::AppHandle;
use crate::error::{Error, Result};
use crate::http::request::User;
use bytes::Bytes;
use http::{HeaderValue, Response, header};

impl AppHandle {
    pub(crate) async fn open_stream(
        &self,
        parts: http::request::Parts,
        user: User,
    ) -> Result<Response<Body>> {
        let hub = &self.inner.hub;
        // Refuse during shutdown before running auth.
        if hub.is_closing() {
            return Err(Error::new("shutting_down")
                .with_status(503)
                .with_message("the server is shutting down")
                .with_header("Retry-After", "1"));
        }
        // A query parser would decode %2C into a separator: read the raw parameter.
        let raw = parts
            .uri
            .query()
            .and_then(|q| raw_query_param(q, "channels"));
        let Some(channels) = crate::stream::parse_channels(raw) else {
            return Err(Error::bad_request(
                "invalid_request",
                "the channels parameter isn't valid percent-encoding",
            ));
        };
        let last = crate::stream::parse_last_event_id(
            parts
                .headers
                .get("last-event-id")
                .and_then(|v| v.to_str().ok()),
        );
        let ae = parts
            .headers
            .get(header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        // Authentication runs before the response starts: a rejected request gets the usual JSON error.
        let ctx = self
            .context(
                parts,
                "/_viewdat/stream".to_owned(),
                Default::default(),
                user,
                None,
            )
            .await?;
        let compress = self.inner.stream.compress.unwrap_or(self.inner.compress);
        let gzip = cfg!(feature = "compression") && compress && accepts_gzip(ae.as_deref());
        let body = hub.open(ctx, channels, last, gzip)?;
        let mut h = respond::no_store();
        h.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/event-stream"),
        );
        h.insert(
            respond::VIEWDAT_PROTOCOL,
            HeaderValue::from_static(crate::PROTOCOL_VERSION),
        );
        // Proxies like nginx would otherwise hold messages back.
        h.insert("x-accel-buffering", HeaderValue::from_static("no"));
        if compress {
            h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
        }
        if gzip {
            h.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        let mut res = respond::build(200, h, Bytes::new()).map(|_| Body::empty());
        *res.body_mut() = Body::stream(body);
        Ok(res)
    }
}
