//! The render worker client, against a stand-in worker (a Python script) that speaks the same lines.
#![cfg(feature = "render-worker")]

use serde_json::json;
use tokio::process::Command;
use viewdat::render_worker::{RenderAs, RenderOptions, RenderWorker};

const FAKE: &str = r#"
import json, os, sys, time
for line in sys.stdin:
    req = json.loads(line)
    doc = req["snapshot"].get("document")
    if doc is None:
        out = {"id": req["id"], "error": {"message": "no document"}}
    elif doc["path"] == "/exit":
        sys.exit(3)
    elif doc["path"] == "/close":
        os.close(1)
        time.sleep(60)
    elif doc["path"] == "/hang":
        time.sleep(60)
    elif doc["path"] == "/pid":
        out = {"id": req["id"], "body": "", "head": str(os.getpid()), "script": ""}
    else:
        big = "x" * 200000 if doc["path"] == "/big" else ""
        out = {"id": req["id"], "body": "<p>" + doc["path"] + "</p>" + big, "head": req.get("as", "route"),
               "script": json.dumps(req.get("initialEnv")), "live": doc["path"] != "/static"}
    sys.stdout.write(json.dumps(out) + "\n")
    sys.stdout.flush()
"#;

fn python() -> Option<&'static str> {
    ["python3", "python"].into_iter().find(|p| {
        std::process::Command::new(p)
            .arg("--version")
            .output()
            .is_ok()
    })
}

fn snap(path: &str) -> serde_json::Value {
    json!({ "path": path, "document": { "viewdat": "1.0", "path": path, "root": null } })
}

#[tokio::test]
async fn renders_concurrently_reports_errors_and_restarts() {
    let Some(py) = python() else {
        eprintln!("skipped: no python on PATH");
        return;
    };
    let mut cmd = Command::new(py);
    cmd.arg("-c").arg(FAKE);
    let worker = RenderWorker::new(cmd);

    let snaps: Vec<_> = (0..20).map(|i| snap(&format!("/p{i}"))).collect();
    let pages = futures::future::join_all(
        snaps
            .iter()
            .map(|s| worker.render(s, RenderOptions::default())),
    )
    .await;
    for (i, p) in pages.into_iter().enumerate() {
        assert_eq!(p.unwrap().body, format!("<p>/p{i}</p>"));
    }
    let page = worker
        .render(
            &snap("/a"),
            RenderOptions {
                initial_env: Some(json!({ "breakpoint": "md" })),
                as_: Some(RenderAs::Region),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        (page.head.as_str(), page.script.as_str()),
        ("region", r#"{"breakpoint": "md"}"#)
    );

    assert!(page.live);
    let quiet = worker
        .render(&snap("/static"), RenderOptions::default())
        .await
        .unwrap();
    assert!(!quiet.live);

    let err = worker
        .render(
            &json!({ "path": "/x", "document": null }),
            RenderOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(err.0, "no document");

    let big = worker
        .render(&snap("/big"), RenderOptions::default())
        .await
        .unwrap();
    assert_eq!(big.body.len(), "<p>/big</p>".len() + 200_000);

    let exited = worker
        .render(&snap("/exit"), RenderOptions::default())
        .await;
    assert!(exited.unwrap_err().0.contains("exited"));
    let again = worker
        .render(&snap("/c"), RenderOptions::default())
        .await
        .unwrap();
    assert_eq!(again.body, "<p>/c</p>");
    worker.close().await;
}

#[tokio::test]
async fn a_slow_render_times_out_and_a_pool_spreads_renders() {
    let Some(py) = python() else {
        eprintln!("skipped: no python on PATH");
        return;
    };
    let command = || {
        let mut cmd = Command::new(py);
        cmd.arg("-c").arg(FAKE);
        cmd
    };

    let worker = RenderWorker::new(command()).timeout(Some(std::time::Duration::from_millis(500)));
    let err = worker
        .render(&snap("/hang"), RenderOptions::default())
        .await
        .unwrap_err();
    assert!(err.0.contains("took longer"), "{err}");
    let again = worker
        .render(&snap("/d"), RenderOptions::default())
        .await
        .unwrap();
    assert_eq!(again.body, "<p>/d</p>");
    worker.close().await;

    let pool = RenderWorker::new(command()).processes(3);
    let s = snap("/pid");
    let pages =
        futures::future::join_all((0..9).map(|_| pool.render(&s, RenderOptions::default()))).await;
    let pids: std::collections::HashSet<_> = pages.into_iter().map(|p| p.unwrap().head).collect();
    assert_eq!(pids.len(), 3);
    pool.close().await;
}

/// A process closes its output a moment before the system reports that it exited. A render in between must start
/// another process, not wait on the old one. Here that moment lasts until the process is killed.
#[tokio::test]
async fn restarts_a_worker_that_closed_its_output_but_has_not_exited() {
    let Some(py) = python() else {
        eprintln!("skipped: no python on PATH");
        return;
    };
    let mut cmd = Command::new(py);
    cmd.arg("-c").arg(FAKE);
    let worker = RenderWorker::new(cmd);
    let closed = worker
        .render(&snap("/close"), RenderOptions::default())
        .await;
    assert!(closed.unwrap_err().0.contains("exited"));
    let next = worker.render(&snap("/a"), RenderOptions::default()).await;
    assert_eq!(next.unwrap().body, "<p>/a</p>");
    worker.close().await;
}
