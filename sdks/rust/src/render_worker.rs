//! A client for a Viewdat render worker: HTML pages for a Rust server.
//!
//! Page markup comes from the app's React registry, so a small TypeScript process the app owns renders it
//! (`viewdat render-worker init` writes one). [`RenderWorker`] starts that process and asks it for pages over stdin
//! and stdout, one JSON line per request.

use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, oneshot};

/// A rendered page in parts, for the app's own HTML shell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedPage {
    /// The view's markup, for the element the client hydrates (`<div id="root">`).
    pub body: String,
    /// `<title>` and the head tags of `meta.head`, for `<head>`.
    pub head: String,
    /// The document script, after `body`: the client hydrates from it.
    pub script: String,
    /// Whether the page needs the client at all (`needsClient`); when not, serve it without the client's script.
    pub live: bool,
}

/// The worker couldn't render a page: it answered with an error, exited, or couldn't be started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderWorkerError(pub String);

impl std::fmt::Display for RenderWorkerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "render worker: {}", self.0)
    }
}

impl std::error::Error for RenderWorkerError {}

/// Per-render options: what `$env` reads until the page hydrates, and `"route"` (default) or `"region"`.
#[derive(Debug, Clone, Default)]
pub struct RenderOptions {
    /// `initialEnv`, e.g. `{"breakpoint": "md"}`.
    pub initial_env: Option<Value>,
    /// `"route"` or `"region"`.
    pub as_: Option<&'static str>,
}

type Pending = Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

struct Running {
    child: Child,
    stdin: ChildStdin,
    pending: Pending,
}

/// Starts a render worker on the first render (for example `Command::new("node").arg("render-worker.js")`) and keeps
/// it running; one process serves concurrent renders. A worker that exits is started again by the next render.
pub struct RenderWorker {
    command: std::sync::Mutex<Command>,
    running: Mutex<Option<Running>>,
    ids: AtomicU64,
}

impl RenderWorker {
    /// A worker run by `command`. Nothing starts until the first render.
    pub fn new(command: Command) -> RenderWorker {
        RenderWorker {
            command: std::sync::Mutex::new(command),
            running: Mutex::new(None),
            ids: AtomicU64::new(1),
        }
    }

    /// Renders a snapshot of a view (protocol §10.1: `path`, `document`, and optionally `etag` and the `theme` the
    /// document names).
    pub async fn render(
        &self,
        snapshot: &Value,
        options: RenderOptions,
    ) -> Result<RenderedPage, RenderWorkerError> {
        let id = self.ids.fetch_add(1, Ordering::Relaxed);
        let mut request = Map::new();
        request.insert("id".into(), json!(id));
        request.insert("snapshot".into(), snapshot.clone());
        if let Some(env) = options.initial_env {
            request.insert("initialEnv".into(), env);
        }
        if let Some(as_) = options.as_ {
            request.insert("as".into(), json!(as_));
        }
        let mut line = serde_json::to_vec(&Value::Object(request))
            .map_err(|e| RenderWorkerError(e.to_string()))?;
        line.push(b'\n');
        let (tx, rx) = oneshot::channel();
        {
            let mut running = self.running.lock().await;
            let worker = self.ensure_started(&mut running)?;
            worker.pending.lock().unwrap().insert(id, tx);
            if let Err(e) = worker.stdin.write_all(&line).await {
                worker.pending.lock().unwrap().remove(&id);
                *running = None;
                return Err(RenderWorkerError(format!("write failed: {e}")));
            }
        }
        let answer = rx
            .await
            .map_err(|_| RenderWorkerError("the render worker exited".into()))?;
        if let Some(e) = answer.get("error") {
            let message = e["message"].as_str().unwrap_or("render failed");
            return Err(RenderWorkerError(message.to_owned()));
        }
        let part = |k: &str| answer[k].as_str().unwrap_or_default().to_owned();
        Ok(RenderedPage {
            body: part("body"),
            head: part("head"),
            script: part("script"),
            live: answer["live"].as_bool().unwrap_or(true),
        })
    }

    /// Stops the worker: closes its stdin and waits for it to exit.
    pub async fn close(&self) {
        if let Some(Running {
            mut child, stdin, ..
        }) = self.running.lock().await.take()
        {
            drop(stdin);
            let _ = child.wait().await;
        }
    }

    fn ensure_started<'a>(
        &self,
        running: &'a mut Option<Running>,
    ) -> Result<&'a mut Running, RenderWorkerError> {
        let alive = match running {
            Some(r) => r.child.try_wait().ok().flatten().is_none(),
            None => false,
        };
        if !alive {
            let mut child = {
                let mut command = self.command.lock().unwrap();
                command
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| RenderWorkerError(format!("couldn't start: {e}")))?
            };
            let stdin = child.stdin.take().expect("piped stdin");
            let stdout = child.stdout.take().expect("piped stdout");
            let pending: Pending = Arc::default();
            let answers = pending.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(answer) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    let Some(id) = answer["id"].as_u64() else {
                        continue;
                    };
                    if let Some(tx) = answers.lock().unwrap().remove(&id) {
                        let _ = tx.send(answer);
                    }
                }
                // Exited: dropping the senders fails every render still waiting.
                answers.lock().unwrap().clear();
            });
            *running = Some(Running {
                child,
                stdin,
                pending,
            });
        }
        Ok(running.as_mut().expect("started"))
    }
}
