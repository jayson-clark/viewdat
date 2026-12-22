//! A client for a Viewdat render worker: HTML pages for a Rust server.
//!
//! Page markup comes from the app's React registry, so a small TypeScript process the app owns renders it
//! (`viewdat render-worker init` writes one). [`RenderWorker`] starts that process and asks it for pages over stdin
//! and stdout, one JSON line per request.

use crate::util::lock;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot};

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

/// Per-render options: what `$env` reads until the page hydrates, and whether the page is a route (default) or a
/// region.
#[derive(Debug, Clone, Default)]
pub struct RenderOptions {
    /// `initialEnv`, e.g. `{"breakpoint": "md"}`.
    pub initial_env: Option<Value>,
    /// What the page renders as; the worker's default (a route) when `None`.
    pub as_: Option<RenderAs>,
}

/// What a page renders as (`"route"` or `"region"` on the wire).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RenderAs {
    /// A whole route's page.
    Route,
    /// A region of a page.
    Region,
}

/// One request line to the worker.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkerRequest<'a> {
    id: u64,
    snapshot: &'a Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    initial_env: Option<&'a Value>,
    #[serde(rename = "as", skip_serializing_if = "Option::is_none")]
    as_: Option<RenderAs>,
}

/// A render counted in its slot's load until it is dropped, answered or not (a cancelled render too).
struct InFlight<'a>(&'a AtomicUsize);

impl<'a> InFlight<'a> {
    fn new(load: &'a AtomicUsize) -> Self {
        load.fetch_add(1, Ordering::Relaxed);
        InFlight(load)
    }
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// The renders waiting on a process; `None` once it closed its output, when nothing sent to it is answered any more.
type Pending = Arc<std::sync::Mutex<Option<HashMap<u64, oneshot::Sender<Value>>>>>;

/// Whether a render still waits for its answer; one that gave up is forgotten.
fn wanted(pending: &Pending, id: u64) -> bool {
    let mut pending = lock(pending);
    let Some(waiting) = pending.as_mut() else {
        return false;
    };
    let gone = waiting.get(&id).is_none_or(oneshot::Sender::is_closed);
    if gone {
        waiting.remove(&id);
    }
    !gone
}

/// Writes a process's requests, one whole line after another. It is a task of its own, so a render that gives up
/// (cancelled, or past its timeout) while the process isn't reading leaves no half a line behind and holds nothing
/// the others need. Dropping the sender ends it, which closes the process's stdin.
async fn write_lines(
    mut stdin: ChildStdin,
    mut lines: mpsc::UnboundedReceiver<(u64, Vec<u8>)>,
    pending: Pending,
) {
    while let Some((id, line)) = lines.recv().await {
        if wanted(&pending, id) && stdin.write_all(&line).await.is_err() {
            // It exited: fail what waits on it, and let the next render start another.
            *lock(&pending) = None;
            return;
        }
    }
}

/// How long `close` waits for a process to finish its renders and exit before it kills it.
const CLOSE_WAIT: Duration = Duration::from_secs(5);

struct Running {
    child: Child,
    lines: mpsc::UnboundedSender<(u64, Vec<u8>)>,
    pending: Pending,
    /// Which start of the slot this is, so a timed-out render stops only the process it was sent to.
    generation: u64,
}

#[derive(Default)]
struct Slot {
    running: std::sync::Mutex<Option<Running>>,
    /// Renders sent to this slot and not yet answered.
    load: AtomicUsize,
    starts: AtomicU64,
}

/// Starts render workers on the first render (for example `Command::new("node").arg("render-worker.js")`) and keeps
/// them running. Each process serves concurrent renders; [`processes`](RenderWorker::processes) starts more of them,
/// for servers whose page rendering is CPU-bound, and each render goes to the one with the fewest renders in flight.
/// A render that takes longer than the [`timeout`](RenderWorker::timeout) (10 s by default) fails and stops its
/// process (a stuck render blocks every render on it, which fail too). A process that exits is started again by the
/// next render.
pub struct RenderWorker {
    command: std::sync::Mutex<Command>,
    slots: Vec<Slot>,
    timeout: Option<Duration>,
    ids: AtomicU64,
}

impl RenderWorker {
    /// A worker run by `command`: one process, 10 s timeout. Nothing starts until the first render.
    pub fn new(command: Command) -> RenderWorker {
        RenderWorker {
            command: std::sync::Mutex::new(command),
            slots: vec![Slot::default()],
            timeout: Some(Duration::from_secs(10)),
            ids: AtomicU64::new(1),
        }
    }

    /// Runs `n` processes (at least 1).
    pub fn processes(mut self, n: usize) -> RenderWorker {
        self.slots = (0..n.max(1)).map(|_| Slot::default()).collect();
        self
    }

    /// How long one render may take; `None` waits forever.
    pub fn timeout(mut self, timeout: Option<Duration>) -> RenderWorker {
        self.timeout = timeout;
        self
    }

    /// Renders a snapshot of a view (protocol §10.1: `path`, `document`, and optionally `etag` and the `theme` the
    /// document names).
    pub async fn render(
        &self,
        snapshot: &Value,
        options: RenderOptions,
    ) -> Result<RenderedPage, RenderWorkerError> {
        let id = self.ids.fetch_add(1, Ordering::Relaxed);
        let request = WorkerRequest {
            id,
            snapshot,
            initial_env: options.initial_env.as_ref(),
            as_: options.as_,
        };
        let mut line =
            serde_json::to_vec(&request).map_err(|e| RenderWorkerError(e.to_string()))?;
        line.push(b'\n');

        let slot = self
            .slots
            .iter()
            .min_by_key(|s| s.load.load(Ordering::Relaxed))
            .expect("at least one slot");
        let answer = {
            let _in_flight = InFlight::new(&slot.load);
            self.ask(slot, id, line).await?
        };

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

    /// Stops the workers: closes their stdin and waits for them to exit, at most 5 s (then it kills them).
    pub async fn close(&self) {
        for slot in &self.slots {
            let running = lock(&slot.running).take();
            if let Some(Running {
                mut child, lines, ..
            }) = running
            {
                drop(lines);
                if tokio::time::timeout(CLOSE_WAIT, child.wait())
                    .await
                    .is_err()
                {
                    let _ = child.kill().await;
                }
            }
        }
    }

    async fn ask(&self, slot: &Slot, id: u64, line: Vec<u8>) -> Result<Value, RenderWorkerError> {
        let (tx, rx) = oneshot::channel();
        let generation = {
            let mut running = lock(&slot.running);
            let worker = self.ensure_started(slot, &mut running)?;
            // Closed since it was checked: `tx` is dropped, which fails this render as `exited`.
            if let Some(waiting) = lock(&worker.pending).as_mut() {
                waiting.insert(id, tx);
            }
            let _ = worker.lines.send((id, line));
            worker.generation
        };
        let exited = |_| RenderWorkerError("the render worker exited".into());
        let Some(limit) = self.timeout else {
            return rx.await.map_err(exited);
        };
        // The time the line waits to be written counts too: a process may be too busy to read it.
        match tokio::time::timeout(limit, rx).await {
            Ok(answer) => answer.map_err(exited),
            Err(_) => {
                // A render that doesn't finish holds the process's only thread: stop it (dropping the child kills
                // it), and let the next render start another.
                let mut running = lock(&slot.running);
                if running.as_ref().is_some_and(|r| r.generation == generation) {
                    *running = None;
                }
                Err(RenderWorkerError(format!(
                    "the render took longer than {limit:?}"
                )))
            }
        }
    }

    fn ensure_started<'a>(
        &self,
        slot: &Slot,
        running: &'a mut Option<Running>,
    ) -> Result<&'a mut Running, RenderWorkerError> {
        let alive = match running {
            // It closes its output a moment before it can be seen to have exited.
            Some(r) => lock(&r.pending).is_some() && r.child.try_wait().ok().flatten().is_none(),
            None => false,
        };
        if !alive {
            let mut child = {
                let mut command = lock(&self.command);
                command
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()
                    .map_err(|e| RenderWorkerError(format!("couldn't start: {e}")))?
            };
            let stdin = child.stdin.take().expect("piped stdin");
            let stdout = child.stdout.take().expect("piped stdout");
            let pending: Pending = Arc::new(std::sync::Mutex::new(Some(HashMap::new())));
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
                    let tx = lock(&answers).as_mut().and_then(|w| w.remove(&id));
                    if let Some(tx) = tx {
                        let _ = tx.send(answer);
                    }
                }
                // Exited: dropping the senders fails every render still waiting, and the next one starts another process.
                *lock(&answers) = None;
            });
            let (lines, queue) = mpsc::unbounded_channel();
            tokio::spawn(write_lines(stdin, queue, pending.clone()));
            *running = Some(Running {
                child,
                lines,
                pending,
                generation: slot.starts.fetch_add(1, Ordering::Relaxed),
            });
        }
        Ok(running.as_mut().expect("started"))
    }
}
