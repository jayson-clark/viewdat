//! The response body type of [`AppHandle::handle`](crate::AppHandle::handle).

use bytes::Bytes;
use std::pin::Pin;
use std::task::Poll;

/// A response body from [`AppHandle::handle`](crate::AppHandle::handle): complete, or streamed
/// (progressive NDJSON documents, SSE). It implements [`http_body::Body`]
/// (so hyper and axum take it as is) and [`futures::Stream`] of `Bytes`.
/// Dropping a streamed body (the client went away) cancels what it was
/// waiting for: deferred renders, or the stream connection.
pub struct Body(BodyKind);

enum BodyKind {
    Full(Option<Bytes>),
    Stream(Pin<Box<dyn futures::Stream<Item = Bytes> + Send>>),
}

impl Body {
    /// A complete body.
    pub fn full(bytes: impl Into<Bytes>) -> Body {
        Body(BodyKind::Full(Some(bytes.into())))
    }
    /// An empty body.
    pub fn empty() -> Body {
        Body(BodyKind::Full(None))
    }
    pub(crate) fn stream(s: impl futures::Stream<Item = Bytes> + Send + 'static) -> Body {
        Body(BodyKind::Stream(Box::pin(s)))
    }
    /// Whether the body is streamed (NDJSON or SSE).
    pub fn is_streaming(&self) -> bool {
        matches!(self.0, BodyKind::Stream(_))
    }
    /// The bytes of a complete body (`None` for a streamed one).
    pub fn into_bytes(self) -> Option<Bytes> {
        match self.0 {
            BodyKind::Full(b) => Some(b.unwrap_or_default()),
            BodyKind::Stream(_) => None,
        }
    }
    /// Every byte of the body, waiting for a streamed one to end (tests,
    /// buffering adapters; an SSE body never ends until its connection closes).
    pub async fn collect_bytes(self) -> Bytes {
        use futures::StreamExt;
        match self.0 {
            BodyKind::Full(b) => b.unwrap_or_default(),
            BodyKind::Stream(s) => {
                let chunks: Vec<Bytes> = s.collect().await;
                let mut out = Vec::with_capacity(chunks.iter().map(Bytes::len).sum());
                for c in chunks {
                    out.extend_from_slice(&c);
                }
                Bytes::from(out)
            }
        }
    }
}

impl std::fmt::Debug for Body {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.0 {
            BodyKind::Full(b) => f.debug_tuple("Body::Full").field(b).finish(),
            BodyKind::Stream(_) => f.write_str("Body::Stream"),
        }
    }
}

impl futures::Stream for Body {
    type Item = Bytes;
    fn poll_next(self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> Poll<Option<Bytes>> {
        match &mut self.get_mut().0 {
            BodyKind::Full(b) => Poll::Ready(b.take().filter(|b| !b.is_empty())),
            BodyKind::Stream(s) => s.as_mut().poll_next(cx),
        }
    }
}

impl http_body::Body for Body {
    type Data = Bytes;
    type Error = std::convert::Infallible;
    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> Poll<Option<std::result::Result<http_body::Frame<Bytes>, Self::Error>>> {
        futures::Stream::poll_next(self, cx).map(|b| b.map(|b| Ok(http_body::Frame::data(b))))
    }
    fn is_end_stream(&self) -> bool {
        matches!(&self.0, BodyKind::Full(b) if b.as_ref().is_none_or(Bytes::is_empty))
    }
    fn size_hint(&self) -> http_body::SizeHint {
        match &self.0 {
            BodyKind::Full(b) => {
                http_body::SizeHint::with_exact(b.as_ref().map_or(0, |b| b.len() as u64))
            }
            BodyKind::Stream(_) => http_body::SizeHint::default(),
        }
    }
}
