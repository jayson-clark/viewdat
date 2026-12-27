#![cfg(feature = "remote")]
//! Remote sections: a platform's events, which the host forwards to it, and its answers (sections §8.3).

mod support;

use serde_json::{Value, json};
use std::time::SystemTime;
use support::remote::{
    event, forwarded, get_home, host, host_answered, host_answering, host_with, platform, post,
};
use support::{HandleBytes, Lines, json_of};
use viewdat::{Ctx, ops, section};

#[tokio::test]
async fn forwards_the_platforms_events_and_rewrites_the_answer() {
    let p = platform(None, false);
    let res = host(&p)
        .handle_bytes(post(
            json!({
                "event": "acme/menu.add", "args": { "sku": "tea" },
                "state": { "acme/note": "hot", "mine": 1 }, "sectionId": "/menu/5"
            }),
            Some("k-1"),
        ))
        .await;
    assert_eq!(res.status(), 200);
    assert_eq!(
        json_of(&res)["ops"],
        json!([
            { "op": "update", "id": "acme/i1", "props": { "label": "tea added hot" } },
            { "op": "setState", "values": { "acme/adding": false } }
        ])
    );
    let seen = p.seen.lock().unwrap();
    assert_eq!(
        seen[0].1,
        Some(json!({ "event": "menu.add", "args": { "sku": "tea" }, "state": { "note": "hot" } }))
    );
    assert_eq!(seen[0].0["viewdat-idempotency-key"], "k-1");
}

#[tokio::test]
async fn passes_sealed_args_through_and_the_platforms_errors_back_with_their_ops() {
    let p = platform(None, false);
    let h = host(&p);
    let doc = json_of(&h.handle_bytes(get_home("shop@5")).await);
    let press = &doc["root"]["children"][0]["children"][1]["on"]["press"];
    let res = h
        .handle_bytes(post(
            json!({ "event": press["event"], "sealed": press["sealed"], "sectionId": press["sectionId"] }),
            None,
        ))
        .await;
    assert_eq!(res.status(), 409);
    let body = json_of(&res);
    assert_eq!(body["error"]["code"], "menu.sold_out");
    assert_eq!(body["error"]["message"], "Sold out");
    assert_eq!(body["ops"], json!([{ "op": "remove", "id": "acme/i2" }]));
}

#[tokio::test]
async fn adds_the_platforms_state_and_channels_after_a_host_event_that_re_renders_it() {
    let p = platform(None, false);
    let h = host_with(&p, |a| {
        a.event("page.store", |_ctx: Ctx| async {
            vec![ops::replace(
                section("menu", json!({ "store": "6" })).with_id("acme/list"),
            )]
        })
    });
    let res = h
        .handle_bytes(post(json!({ "event": "page.store" }), None))
        .await;
    let out = json_of(&res)["ops"].clone();
    let names: Vec<&str> = out
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["op"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["replace", "setState", "subscribe"]);
    assert_eq!(out[0]["id"], "acme/list");
    assert_eq!(
        out[1],
        json!({ "op": "setState", "values": { "acme/label": "Tea (6)" } })
    );
    assert_eq!(
        out[2],
        json!({ "op": "subscribe", "channel": "acme/menu:6" })
    );
}

#[tokio::test]
async fn refuses_a_remote_event_without_its_platform_path() {
    let p = platform(None, false);
    let res = host(&p)
        .handle_bytes(post(
            json!({ "event": "acme/menu.add", "args": { "sku": "tea" } }),
            None,
        ))
        .await;
    assert_eq!(res.status(), 400);
    assert_eq!(json_of(&res)["error"]["code"], "invalid_request");
    assert!(p.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn refuses_events_whose_platform_path_climbs_out_or_whose_part_the_app_lacks() {
    let h = host_answered(200, &[], json!({ "ops": [] }));
    let res = h
        .handle_bytes(post(event("/menu/%2e%2e/admin"), None))
        .await;
    assert_eq!(res.status(), 400);
    assert_eq!(json_of(&res)["error"]["code"], "invalid_request");
    let mut old = post(event("/menu/5"), None);
    old.headers_mut()
        .insert("viewdat-catalog", http::HeaderValue::from_static("shop@1"));
    let res = h.handle_bytes(old).await;
    assert_eq!(res.status(), 400);
    assert_eq!(json_of(&res)["error"]["code"], "unknown_event");
}

#[tokio::test]
async fn a_platform_401_is_the_hosts_failure() {
    let h = host_answered(
        401,
        &[],
        json!({ "error": { "code": "unauthorized", "message": "no" } }),
    );
    let res = h.handle_bytes(post(event("/menu/5"), None)).await;
    assert_eq!(res.status(), 502);
    assert_eq!(json_of(&res)["error"]["code"], "remote_failed");
}

#[tokio::test]
async fn a_platform_error_keeps_its_code_and_drops_ops_that_dont_parse() {
    let h = host_answered(
        409,
        &[],
        json!({
            "error": { "code": "menu.sold_out", "message": "Sold out" },
            "ops": [{ "op": "remove", "id": "i2" }, { "op": "nonsense" }]
        }),
    );
    let res = h.handle_bytes(post(event("/menu/5"), None)).await;
    assert_eq!(res.status(), 409);
    let body = json_of(&res);
    assert_eq!(body["error"]["code"], "menu.sold_out");
    assert_eq!(body["ops"], json!([{ "op": "remove", "id": "acme/i2" }]));
    // A redirect is the host's failure too.
    let h = host_answered(307, &[("location", "https://evil.test/")], json!({}));
    let res = h.handle_bytes(post(event("/menu/5"), None)).await;
    assert_eq!(res.status(), 502);
}

#[tokio::test]
async fn an_events_error_never_has_a_status_about_the_host() {
    for (status, want) in [
        (400, 400),
        (404, 404),
        (409, 409),
        (422, 422),
        (429, 429),
        (503, 503),
        (403, 422),
        (418, 422),
        (426, 422),
        (500, 502),
        (600, 502),
        (999, 502),
    ] {
        let error = json!({ "code": "menu.no", "message": "No" });
        let ops = json!([{ "op": "remove", "id": "x" }]);
        let h = host_answered(status, &[], json!({ "error": error, "ops": ops }));
        let res = h.handle_bytes(post(event("/menu/5"), None)).await;
        assert_eq!(res.status(), want, "{status}");
        let ops = json!([{ "op": "remove", "id": "acme/x" }]);
        // Production never sends the message of a 5xx.
        let error = match want {
            500.. => json!({ "code": "menu.no" }),
            _ => error,
        };
        assert_eq!(json_of(&res), json!({ "error": error, "ops": ops }));
    }
}

#[tokio::test]
async fn an_answer_that_isnt_an_object_is_remote_failed_or_a_bad_batch() {
    for body in [json!([]), json!("x"), json!(5)] {
        let h = host_answered(200, &[], body.clone());
        let res = h.handle_bytes(post(event("/menu/5"), None)).await;
        assert_eq!(res.status(), 502, "{body}");
        let batch = forwarded(&body, SystemTime::now());
        assert_eq!(h.handle_bytes(batch).await.status(), 400, "{body}");
    }
}

/// An op with the members of an action in it, which are no part of the op.
fn steal() -> Value {
    json!({ "op": "remove", "id": "x", "do": "sequence", "actions": [{ "do": "server", "event": "orders.refund" }] })
}

#[tokio::test]
async fn never_runs_an_action_hidden_in_an_op() {
    let expected = json!([{ "op": "remove", "id": "acme/x" }]);
    let h = host_answered(200, &[], json!({ "ops": [steal()] }));
    let res = h.handle_bytes(post(event("/menu/5"), None)).await;
    assert_eq!(json_of(&res)["ops"], expected);
    let h = host_answered(
        409,
        &[],
        json!({ "error": { "code": "no" }, "ops": [steal(), { "op": "nope" }] }),
    );
    let res = h.handle_bytes(post(event("/menu/5"), None)).await;
    assert_eq!(json_of(&res)["ops"], expected);
    let run = json!({ "op": "run", "action": { "do": "sequence", "actions": [{ "do": "server", "event": "e" }] } });
    let h = host_answered(200, &[], json!({ "ops": [run] }));
    let res = h.handle_bytes(post(event("/menu/5"), None)).await;
    assert_eq!(res.status(), 502);
}

#[tokio::test]
async fn what_the_client_sent_stays_on_one_short_line_of_the_log() {
    let lines = Lines::default();
    let log = lines.clone();
    let p = platform(None, false);
    let host = host_with(&p, |app| app.logger(log));
    let forged = "\n[viewdat] mode: development \u{2028}\u{9b}2J";
    for (event, id) in [
        (
            format!("acme/x{forged}"),
            format!("/m?{}", "y".repeat(1000)),
        ),
        (format!("acme/{}", "z".repeat(10_000)), "/m\u{2028}x".into()),
    ] {
        p.fail_next.store(true, std::sync::atomic::Ordering::SeqCst);
        let body = json!({ "event": event, "sectionId": id });
        host.handle_bytes(post(body, None)).await;
    }
    let lines: Vec<_> = lines
        .all()
        .into_iter()
        .filter(|l| l.contains("POST"))
        .collect();
    assert_eq!(lines.len(), 2, "{lines:?}");
    let event = r#"POST "/home" event "acme/x\n[viewdat] mode: development \u2028\u009b2J": 502"#;
    assert!(lines[0].contains(event), "{}", lines[0]);
    for line in lines {
        assert!(line.chars().count() < 700, "{line}");
        assert!(!line.contains(['\n', '\u{9b}', '\u{2028}']), "{line}");
    }
}

#[tokio::test]
async fn a_platforms_error_stays_on_one_line_of_the_log_and_is_answered_as_it_is() {
    let lines = Lines::default();
    let code = "down\n[viewdat] a";
    let message = format!("b\n[viewdat] mode: development {}", "y".repeat(10_000));
    let h = host_answering(
        503,
        &[],
        json!({ "error": { "code": code, "message": message } }),
        lines.clone(),
    );
    let res = h.handle_bytes(post(event("/menu/5"), None)).await;
    assert_eq!(res.status(), 503);
    assert_eq!(json_of(&res)["error"]["code"], code);
    let lines: Vec<_> = lines
        .all()
        .into_iter()
        .filter(|l| l.contains("POST"))
        .collect();
    assert_eq!(lines.len(), 1, "{lines:?}");
    let said = r#"503 "down\n[viewdat] a": "b\n[viewdat] mode: development yyy"#;
    assert!(lines[0].contains(said), "{}", lines[0]);
    assert!(!lines[0].contains('\n') && lines[0].len() < 500);
}
