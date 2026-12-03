//! Progressive and stream conformance (spec/conformance/fixtures/{progressive,stream}).

mod support;

use serde_json::Value;
use support::streaming::{run_progressive, run_stream};
use viewdat::__private::jcs;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_progressive_fixture_matches() {
    if !support::has_spec() {
        return;
    }
    let fixtures = support::fixtures("progressive");
    assert!(fixtures.len() >= 19);
    let mut failures = Vec::new();
    for (name, fx) in &fixtures {
        let got = run_progressive(fx).await;
        let exp = &fx["expect"];
        for k in ["progressive", "plain"] {
            if jcs(&got[k]) != jcs(&exp[k]) {
                failures.push(format!(
                    "{name} ({k}): {}\n  expected {}\n  got      {}",
                    fx["description"], exp[k], got[k]
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n\n"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_stream_fixture_matches() {
    if !support::has_spec() {
        return;
    }
    let fixtures = support::fixtures("stream");
    assert!(fixtures.len() >= 14);
    let mut failures = Vec::new();
    for (name, fx) in &fixtures {
        let (hello, got) = run_stream(fx).await;
        // The hello holds nothing but, optionally, recoveryWindow (streaming §2.2).
        if hello
            .as_object()
            .is_none_or(|h| h.keys().any(|k| k != "recoveryWindow"))
        {
            failures.push(format!("{name}: bad hello {hello}"));
        }
        for k in ["expect", "others", "steps"] {
            let exp = fx.get(k).cloned().unwrap_or(Value::Null);
            let g = got.get(k).cloned().unwrap_or(Value::Null);
            if jcs(&exp) != jcs(&g) {
                failures.push(format!(
                    "{name} ({k}): {}\n  expected {exp}\n  got      {g}",
                    fx["description"]
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n\n"));
}
