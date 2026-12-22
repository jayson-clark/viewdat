//! Remote sections (sections §8): a view of another Viewdat server (the platform), loaded server to server and
//! shown as a section of this one (the host). The platform's ids, state keys, events, and channels are put in the
//! remote's namespace on the way out, and its events and channel batches are forwarded back.
//!
//! Requests go through a [`RemoteTransport`]. The default one is a `reqwest` client with the bundled webpki
//! roots, which don't include private CAs: to reach a server whose certificate a private CA issued, set
//! [`Remote::transport`] / [`ForwardTarget::transport`] to a client that trusts it.

#[cfg(feature = "remote")]
mod forward;
pub(crate) mod ids;
#[cfg(feature = "remote")]
mod platform;
#[cfg(feature = "remote")]
mod rewrite;
#[cfg(feature = "remote")]
mod signature;
mod sink;
#[cfg(feature = "remote")]
mod transport;

use crate::error::Error;
#[cfg(feature = "remote")]
pub use forward::ForwardTarget;
#[cfg(feature = "remote")]
pub(crate) use forward::Forwards;
pub(crate) use ids::RemoteIds;
#[cfg(feature = "remote")]
pub use platform::Remote;
#[cfg(feature = "remote")]
pub use rewrite::{Envelope, Rewriter, RewrittenDocument, is_platform_path, split_section_id};
#[cfg(feature = "remote")]
pub use signature::{sign_batch, verify_signature};
pub(crate) use sink::SinkRef;
#[cfg(feature = "remote")]
pub use transport::RemoteTransport;

/// Without the feature, an app has no remotes: there is nothing to make one with.
#[cfg(not(feature = "remote"))]
pub(crate) enum Remote {}

fn failed(message: impl Into<String>) -> Error {
    Error::new("remote_failed")
        .with_status(502)
        .with_message(message)
}
