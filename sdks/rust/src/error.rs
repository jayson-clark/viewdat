//! Errors with protocol codes (http.md §6) and the logger.

use crate::ops::Op;
use std::fmt;

/// `Result<T, viewdat::Error>`.
pub type Result<T, E = Error> = std::result::Result<T, E>;

/// An error with a protocol error code, rendered as
/// `{ "error": { "code", "message" }, "ops"? }` (http.md §6). Return it from a
/// handler, the auth hook, or a section to choose the status and recovery ops:
///
/// ```
/// use viewdat::{Error, refresh};
/// let e = Error::new("cart.not_found").with_status(404).with_ops([refresh()]);
/// ```
///
/// Any other error converts with `?` into `internal` (500). In production no
/// 5xx response carries a message (only the code); the message and its source
/// go to the app's [`Logger`] with the request's method and path.
pub struct Error(pub(crate) Box<ErrorInner>);

pub(crate) struct ErrorInner {
    pub(crate) code: String,
    pub(crate) status: u16,
    pub(crate) message: Option<String>,
    pub(crate) ops: Vec<Op>,
    /// Recovery ops already encoded for the client (set by the event pipeline).
    pub(crate) encoded_ops: Option<String>,
    pub(crate) headers: Vec<(String, String)>,
    /// A platform's answer to an event (sections §8.3): its code and message are quoted in the log.
    pub(crate) from_platform: bool,
    pub(crate) source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

impl Error {
    /// An error with `code` and status 500.
    pub fn new(code: impl Into<String>) -> Self {
        Error(Box::new(ErrorInner {
            code: code.into(),
            status: 500,
            message: None,
            ops: Vec::new(),
            encoded_ops: None,
            headers: Vec::new(),
            from_platform: false,
            source: None,
        }))
    }

    /// The HTTP status (default 500).
    pub fn with_status(mut self, status: u16) -> Self {
        self.0.status = status;
        self
    }

    /// For developers and logs; clients don't show it. Production responses
    /// include it only when the status is below 500.
    pub fn with_message(mut self, message: impl Into<String>) -> Self {
        self.0.message = Some(message.into());
        self
    }

    /// Ops the client applies before running `onError` (e.g. `viewdat::refresh()`).
    pub fn with_ops<O: Into<Op>>(mut self, ops: impl IntoIterator<Item = O>) -> Self {
        self.0.ops = ops.into_iter().map(Into::into).collect();
        self
    }

    /// An extra response header (e.g. `Retry-After`).
    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.0.headers.push((name.into(), value.into()));
        self
    }

    /// The underlying error, for logs (never sent to clients).
    pub fn with_source(
        mut self,
        source: impl Into<Box<dyn std::error::Error + Send + Sync>>,
    ) -> Self {
        self.0.source = Some(source.into());
        self
    }

    /// 401 `unauthorized`.
    pub fn unauthorized() -> Self {
        Error::new("unauthorized").with_status(401)
    }
    /// 403 `forbidden`.
    pub fn forbidden() -> Self {
        Error::new("forbidden").with_status(403)
    }
    /// 404 `not_found`.
    pub fn not_found(message: impl Into<String>) -> Self {
        Error::new("not_found")
            .with_status(404)
            .with_message(message)
    }
    /// 400 with `code`.
    pub fn bad_request(code: impl Into<String>, message: impl Into<String>) -> Self {
        Error::new(code).with_status(400).with_message(message)
    }
    /// 500 `internal`.
    pub fn internal(message: impl Into<String>) -> Self {
        Error::new("internal").with_message(message)
    }

    /// A copy for another waiter of the same event (the `source` is dropped, as it isn't `Clone`).
    pub(crate) fn duplicate(&self) -> Error {
        Error(Box::new(ErrorInner {
            code: self.0.code.clone(),
            status: self.0.status,
            message: self.0.message.clone(),
            ops: self.0.ops.clone(),
            encoded_ops: self.0.encoded_ops.clone(),
            headers: self.0.headers.clone(),
            from_platform: self.0.from_platform,
            source: self.0.source.as_ref().map(|s| s.to_string().into()),
        }))
    }

    /// The protocol error code (`cart.not_found`, `internal`, ...).
    pub fn code(&self) -> &str {
        &self.0.code
    }
    /// The HTTP status.
    pub fn status(&self) -> u16 {
        self.0.status
    }
    /// The message, or the code when there is none.
    pub fn message(&self) -> &str {
        self.0.message.as_deref().unwrap_or(&self.0.code)
    }
    /// The recovery ops.
    pub fn ops(&self) -> &[Op] {
        &self.0.ops
    }
    /// The extra response headers.
    pub fn headers(&self) -> &[(String, String)] {
        &self.0.headers
    }
    /// The underlying error, if any.
    pub fn source(&self) -> Option<&(dyn std::error::Error + Send + Sync + 'static)> {
        self.0.source.as_deref()
    }
}

impl fmt::Debug for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("viewdat::Error")
            .field("code", &self.0.code)
            .field("status", &self.0.status)
            .field("message", &self.message())
            .field("ops", &self.0.ops.len())
            .field("source", &self.0.source)
            .finish()
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({}): {}", self.0.code, self.0.status, self.message())
    }
}

// viewdat::Error deliberately doesn't implement std::error::Error, so that any
// std error converts into it with `?` (as `internal`).
impl<E: std::error::Error + Send + Sync + 'static> From<E> for Error {
    fn from(e: E) -> Self {
        Error::internal(e.to_string()).with_source(e)
    }
}

/// Where the SDK reports the resolved mode, what it stripped, failed
/// sections, and 5xx errors. Implement it to route messages to `tracing` or `log`.
pub trait Logger: Send + Sync {
    /// Informational lines (the resolved mode, once). The default ignores them.
    fn info(&self, message: &str) {
        let _ = message;
    }
    /// Something was stripped, ignored, or looks wrong.
    fn warn(&self, message: &str);
    /// A request, section, or delivery failed.
    fn error(&self, message: &str);
}

/// The default logger: `[viewdat] ...` on stderr.
#[derive(Debug, Default, Clone, Copy)]
pub struct StderrLogger;

impl Logger for StderrLogger {
    fn info(&self, message: &str) {
        eprintln!("[viewdat] {message}");
    }
    fn warn(&self, message: &str) {
        eprintln!("[viewdat] {message}");
    }
    fn error(&self, message: &str) {
        eprintln!("[viewdat] {message}");
    }
}
