//! Publishing (streaming §2.1.1) and the stream tier's `AppHandle` methods.

use super::*;

impl crate::AppHandle {
    /// Publishes a source batch to a channel and resolves with its seq
    /// (streaming §2.1.1). The ops may hold section references anywhere a
    /// node goes: the server holding each subscriber's connection expands
    /// them with that subscriber's context, once per variant. Defers are
    /// awaited here, since a published batch travels as JSON. Inline nodes go
    /// to every subscriber unchanged: in development the SDK warns about
    /// string props on them. Ops whose JSON nests more than 256 deep are an
    /// error (`invalid_output`).
    pub fn publish(
        &self,
        channel: impl Into<String>,
        ops: impl crate::IntoOps,
    ) -> impl std::future::Future<Output = crate::Result<u64>> + Send + 'static {
        let app = self.clone();
        let channel = channel.into();
        let ops = ops.into_ops();
        async move {
            if !valid_channel(&channel) {
                return Err(crate::Error::internal(
                    "publish: the channel must be a string of 1 to 256 characters",
                ));
            }
            let mut ops = resolve_published_defers(&app, ops?).await?;
            if !app.inner.remotes.is_empty() {
                crate::remote::RemoteIds::new(app.inner.clone(), Some("publish".into()))
                    .own_ops(&mut ops);
            }
            if app.inner.mode == Mode::Development {
                warn_inline(&app, &channel, &ops);
            }
            let json = crate::Encoder::new().source().ops(&ops)?;
            // Every instance would send it empty.
            if crate::json::nests_too_deep(json.as_bytes()) {
                return Err(crate::Error::new("invalid_output").with_message(format!(
                    "publish({}): the ops nest more than {} objects and lists deep",
                    quoted(&channel),
                    crate::json::MAX_NESTING
                )));
            }
            // Hosts that show this app's views as remote sections get the batch too (sections §8.4).
            #[cfg(feature = "remote")]
            let targets = app.forward_targets(&channel);
            let backend = app.inner.backend.clone();
            let seq = if in_delivery() {
                // Re-entered from a channel render: publishing inline could wait on the
                // very delivery it runs in. Spawn it, and don't wait for fan-out capacity.
                let channel = channel.clone();
                tokio::spawn(async move { backend.publish(&channel, json).await })
                    .await
                    .unwrap_or_else(|e| {
                        Err(crate::Error::internal(format!(
                            "publish: the task failed: {e}"
                        )))
                    })?
            } else {
                let seq = backend.publish(&channel, json).await?;
                app.inner.hub.capacity().await;
                seq
            };
            #[cfg(feature = "remote")]
            if !targets.is_empty() {
                app.forward_batch(channel, ops, targets);
            }
            Ok(seq)
        }
    }

    /// Stream tier counters for this instance (docs/guide/performance.md, Measuring).
    pub fn stream_metrics(&self) -> StreamMetrics {
        self.inner.hub.metrics()
    }

    /// Graceful shutdown of the stream tier: from now on new stream
    /// connections get `503 shutting_down` (`Retry-After: 1`), and every open
    /// one is closed: each body ends, and clients reconnect (to another
    /// instance) and replay. Call it when the server starts shutting down,
    /// before waiting for in-flight requests (axum's graceful shutdown waits
    /// for open bodies, so SSE connections would otherwise hold it forever).
    pub fn drain_streams(&self) {
        self.inner.hub.close_all();
    }

    /// The channel backend (the [`StreamOptions::backend`], or an in-memory one).
    pub fn backend(&self) -> Arc<dyn ChannelBackend> {
        self.inner.backend.clone()
    }
}

async fn resolve_published_defers(app: &crate::AppHandle, ops: Vec<Op>) -> crate::Result<Vec<Op>> {
    let mut out = Vec::with_capacity(ops.len());
    let results = join_all(ops.into_iter().map(|o| async move {
        Ok::<_, crate::Error>(match o {
            Op::Replace {
                id,
                node,
                animate,
                if_exists,
            } => {
                let deferred = matches!(node, Node::Defer(_));
                published_tree(app.clone(), node).await?.map(|mut node| {
                    // A defer's own id gives way to the one of the node it replaces.
                    if let Some(own) = node.id_mut().filter(|_| deferred) {
                        *own = Some(id.clone());
                    }
                    Op::Replace {
                        id,
                        node,
                        animate,
                        if_exists,
                    }
                })
            }
            Op::Root {
                node: Some(node),
                animate,
            } => published_tree(app.clone(), node)
                .await?
                .map(|node| Op::Root {
                    node: Some(node),
                    animate,
                }),
            Op::Insert {
                parent,
                nodes,
                slot,
                at,
                animate,
            } => {
                let nodes = published_list(app.clone(), nodes).await?;
                (!nodes.is_empty()).then_some(Op::Insert {
                    parent,
                    nodes,
                    slot,
                    at,
                    animate,
                })
            }
            other => Some(other),
        })
    }))
    .await;
    for r in results {
        if let Some(o) = r? {
            out.push(o);
        }
    }
    Ok(out)
}

fn published_list(
    app: crate::AppHandle,
    list: Vec<Node>,
) -> BoxFuture<'static, crate::Result<Vec<Node>>> {
    async move {
        let mut out = Vec::with_capacity(list.len());
        for r in join_all(list.into_iter().map(|n| published_tree(app.clone(), n))).await {
            if let Some(n) = r? {
                out.push(n);
            }
        }
        Ok(out)
    }
    .boxed()
}

/// Resolves the defers in a published tree, keeping section references for the subscribers' expansion.
fn published_tree(
    app: crate::AppHandle,
    n: Node,
) -> BoxFuture<'static, crate::Result<Option<Node>>> {
    match n {
        Node::Section(_) => futures::future::ready(Ok(Some(n))).boxed(),
        Node::Element(e) if !e.has_refs() => {
            futures::future::ready(Ok(Some(Node::Element(e)))).boxed()
        }
        Node::Element(mut e) => async move {
            e.children = published_list(app.clone(), std::mem::take(&mut e.children)).await?;
            for (_, list) in &mut e.slots {
                *list = published_list(app.clone(), std::mem::take(list)).await?;
            }
            if let Some(fb) = e.fallback.take() {
                e.fallback = published_tree(app, *fb).await?.map(Box::new);
            }
            Ok(Some(Node::Element(e)))
        }
        .boxed(),
        Node::Defer(d) => async move {
            let with_id = |mut n: Node| -> Node {
                if let Some(own) = n.id_mut() {
                    *own = Some(d.id.clone());
                }
                n
            };
            let rendered = async {
                let out = crate::expand::run_defer(&d, app.inner.defer_timeout).await?;
                match published_tree(app.clone(), out).await? {
                    Some(n) => Ok(with_id(n)),
                    None => Err(crate::Error::new("render_failed")
                        .with_message(format!("defer \"{}\" rendered nothing", d.id))),
                }
            }
            .await;
            match rendered {
                Ok(n) => Ok(Some(n)),
                Err(e) => {
                    if let Some(fb) = &d.fallback {
                        app.inner
                            .logger
                            .error(&format!("publish: {}; using its fallback", e.message()));
                        return published_tree(app.clone(), with_id((**fb).clone())).await;
                    }
                    if app.inner.mode == Mode::Development {
                        return Err(e);
                    }
                    app.inner
                        .logger
                        .error(&format!("publish: {}; removed", e.message()));
                    Ok(None)
                }
            }
        }
        .boxed(),
    }
}

/// Development warning: inline nodes in a published batch go to every subscriber unchanged (streaming §2.1.1).
fn warn_inline(app: &crate::AppHandle, channel: &str, ops: &[Op]) {
    fn visit(cat: &crate::Catalog, n: &Node, path: String, found: &mut Vec<String>) {
        let Node::Element(e) = n else {
            return;
        };
        for (k, v) in &e.props {
            if v.is_string() && cat.prop_token_group(&e.type_, k).is_none() {
                found.push(format!("{path} {}.{k}", e.type_));
            }
        }
        for (i, c) in e.children.iter().enumerate() {
            visit(cat, c, format!("{path}.children[{i}]"), found);
        }
        for (s, list) in &e.slots {
            for (i, c) in list.iter().enumerate() {
                visit(cat, c, format!("{path}.slots.{s}[{i}]"), found);
            }
        }
        if let Some(fb) = &e.fallback {
            visit(cat, fb, format!("{path}.fallback"), found);
        }
    }
    let cat = &app.inner.catalog;
    let mut found = Vec::new();
    for (i, o) in ops.iter().enumerate() {
        match o {
            Op::Replace { node, .. }
            | Op::Root {
                node: Some(node), ..
            } => visit(cat, node, format!("ops[{i}].node"), &mut found),
            Op::Insert { nodes, .. } => {
                for (j, n) in nodes.iter().enumerate() {
                    visit(cat, n, format!("ops[{i}].nodes[{j}]"), &mut found);
                }
            }
            _ => {}
        }
    }
    if !found.is_empty() {
        app.inner.logger.warn(&format!(
            "publish({}): inline nodes go to every subscriber unchanged, but these carry string props (localized text?): {}. Publish a section reference instead (streaming §2.1.1).",
            quoted(channel),
            found.join(", ")
        ));
    }
}
