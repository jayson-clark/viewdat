//! Running an event (http.md §4, §5): routing, the sealed-args check, the
//! handler, single-flight dedupe, and the encoded ops.

use crate::app::{AppHandle, EventEntry, PathParams};
use crate::ctx::{Ctx, EventInfo};
use crate::error::{Error, Result};
use crate::expand::expand_ops;
use crate::http::request::{EventRequest, User};
use crate::util::lock;
use futures::FutureExt;
use futures::future::{BoxFuture, Shared};
use std::sync::Arc;

/// An event request being handled. A retry with the same `Viewdat-Idempotency-Key` that arrives meanwhile
/// waits on this for the first attempt's result (http.md §5).
#[derive(Clone)]
pub(crate) struct Flight(Shared<BoxFuture<'static, Option<Arc<Result<String>>>>>);

/// The events being handled, by (identity, `Viewdat-Idempotency-Key`).
pub(crate) type InFlight = std::collections::HashMap<(Box<str>, Box<str>), Flight>;

/// Removes the in-flight entry when the first attempt ends, however it ends. Dropping it unfinished
/// (the request was cancelled) lets a waiting retry run the event itself.
struct Leader<'a> {
    app: &'a AppHandle,
    key: (Box<str>, Box<str>),
    tx: Option<tokio::sync::oneshot::Sender<Arc<Result<String>>>>,
}

impl Leader<'_> {
    fn finish(mut self, outcome: &Result<String>) {
        let copy = match outcome {
            Ok(body) => Ok(body.clone()),
            Err(e) => Err(e.duplicate()),
        };
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(Arc::new(copy));
        }
    }
}

impl Drop for Leader<'_> {
    fn drop(&mut self) {
        lock(&self.app.inner.in_flight).remove(&self.key);
    }
}

enum Joined<'a> {
    Leader(Leader<'a>),
    Follower(Flight),
}

impl AppHandle {
    fn join_flight(&self, identity: &str, idempotency_key: &str) -> Joined<'_> {
        let key: (Box<str>, Box<str>) = (identity.into(), idempotency_key.into());
        let mut map = lock(&self.inner.in_flight);
        if let Some(f) = map.get(&key) {
            return Joined::Follower(f.clone());
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        map.insert(
            key.clone(),
            Flight(async move { rx.await.ok() }.boxed().shared()),
        );
        Joined::Leader(Leader {
            app: self,
            key,
            tx: Some(tx),
        })
    }

    /// The handler for `name` at `rel`: the first view on this path with such an event, else the
    /// global event of that name. Nothing is allocated until a view matches.
    fn route_event<'a>(&'a self, rel: &str, name: &str) -> Option<(&'a EventEntry, PathParams)> {
        let view = self.inner.views.iter().find_map(|r| {
            let entry = r.value.events.iter().find(|(n, _)| n == name)?;
            r.is_match(rel).then_some((&entry.1, r))
        });
        match view {
            Some((entry, route)) => Some((entry, route.params(rel))),
            None => self.inner.events.get(name).map(|e| (e, PathParams::new())),
        }
    }

    /// Runs an event; returns the response body `{"ops":[...]}`.
    pub(crate) async fn run_event(
        &self,
        parts: http::request::Parts,
        req: EventRequest,
        user: User,
        idempotency_key: Option<String>,
        force_validate: bool,
    ) -> Result<String> {
        let rel = self.rel_path(parts.uri.path())?;
        // A remote's event (`ns/event`) goes to its platform, after the visitor is authenticated (sections §8.3).
        #[cfg(feature = "remote")]
        if let Some(remote) = self.remote_of(&req.event) {
            let remote = remote.clone();
            let rel = rel.to_owned();
            let ctx = self
                .context(parts, rel, PathParams::new(), user, req.section_id.clone())
                .await?;
            return match remote.forward(&ctx, &req, idempotency_key.as_deref()).await {
                Ok(ops) => {
                    let encoded = self.encoder_for(&ctx, force_validate).ops(&ops)?;
                    Ok(format!("{{\"ops\":{encoded}}}"))
                }
                Err(mut e) => {
                    if !e.0.ops.is_empty() {
                        let ops = std::mem::take(&mut e.0.ops);
                        e.0.encoded_ops = Some(self.encoder_for(&ctx, force_validate).ops(&ops)?);
                    }
                    Err(e)
                }
            };
        }
        let Some((entry, params)) = self.route_event(rel, &req.event) else {
            return Err(Error::bad_request(
                "unknown_event",
                format!("no handler for event \"{}\" at {rel}", req.event),
            ));
        };
        let rel = rel.to_owned();
        // Authentication first (`401`), then the sealed handler's checks (protocol §7.3.1, http.md §4).
        let ctx = self
            .context(parts, rel.clone(), params, user, req.section_id)
            .await?;
        #[cfg(feature = "sealing")]
        let args = if entry.sealed {
            self.open_seal(&rel, &req.event, req.sealed.as_deref())?
        } else if req.sealed.is_some() {
            return Err(Error::bad_request(
                "invalid_seal",
                format!(
                    "the event \"{}\" carries a sealed, but its handler is not registered sealed",
                    req.event
                ),
            ));
        } else {
            req.args
        };
        #[cfg(not(feature = "sealing"))]
        let args = req.args;
        let info = ctx.inner.event.get_or_init(|| EventInfo {
            name: req.event,
            args,
            state: req.state,
            idempotency_key,
        });
        // The args are validated now (`400 invalid_args`), by reference; the handler's body runs only below.
        let call = (entry.call)(ctx.clone(), &info.args)?;

        let (Some(store), Some(id)) = (&self.inner.dedupe, &info.idempotency_key) else {
            return self.run_handler(&ctx, call, force_validate).await;
        };
        loop {
            match self.join_flight(ctx.resolve_identity()?, id) {
                Joined::Follower(flight) => match flight.0.await {
                    Some(outcome) => {
                        return match &*outcome {
                            Ok(body) => Ok(body.clone()),
                            Err(e) => Err(e.duplicate()),
                        };
                    }
                    // The first attempt was cancelled: run it here.
                    None => continue,
                },
                Joined::Leader(leader) => {
                    let outcome = async {
                        if let Some(cached) = store.get(id, &ctx).await {
                            return Ok(cached);
                        }
                        let body = self.run_handler(&ctx, call, force_validate).await?;
                        store.set(id, &ctx, &body).await;
                        Ok(body)
                    }
                    .await;
                    leader.finish(&outcome);
                    return outcome;
                }
            }
        }
    }

    /// Runs the handler and encodes its ops for this client.
    async fn run_handler(
        &self,
        ctx: &Ctx,
        call: crate::app::EventFuture,
        force_validate: bool,
    ) -> Result<String> {
        let list = match call.await {
            Ok(list) => list,
            Err(mut e) => {
                // Encode recovery ops in this client's context too.
                if !e.0.ops.is_empty() {
                    #[cfg_attr(not(feature = "remote"), allow(unused_mut))]
                    let mut ops = expand_ops(std::mem::take(&mut e.0.ops), ctx).await?;
                    // A remote section re-rendered here adds its state and channels after (sections §8.1).
                    #[cfg(feature = "remote")]
                    ops.extend(ctx.remote.ops());
                    e.0.encoded_ops = Some(self.encoder_for(ctx, force_validate).ops(&ops)?);
                }
                return Err(e);
            }
        };
        #[cfg_attr(not(feature = "remote"), allow(unused_mut))]
        let mut ops = expand_ops(list, ctx).await?;
        #[cfg(feature = "remote")]
        ops.extend(ctx.remote.ops());
        let encoded = self.encoder_for(ctx, force_validate).ops(&ops)?;
        Ok(format!("{{\"ops\":{encoded}}}"))
    }

    /// The checks of a sealed handler (protocol §7.3.1, http.md §4): the seal is genuine and made
    /// for this event and path (`400 invalid_seal`). Returns the sealed args.
    #[cfg(feature = "sealing")]
    fn open_seal(&self, rel: &str, event: &str, sealed: Option<&str>) -> Result<serde_json::Value> {
        let invalid = || {
            Error::bad_request(
                "invalid_seal",
                "the event's sealed is missing, malformed, or doesn't match its event and path",
            )
        };
        let keys = self.inner.sealing.as_ref().ok_or_else(invalid)?;
        let sealed = sealed.ok_or_else(invalid)?;
        let path = crate::seal::routed_path(rel).ok_or_else(invalid)?;
        keys.open(sealed, event, &path).ok_or_else(invalid)
    }
}
