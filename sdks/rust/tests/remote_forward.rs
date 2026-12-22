#![cfg(feature = "remote")]
//! Remote sections: the batches a platform forwards to its hosts, their keys, and their signatures (sections §8.4).

mod support;

use bytes::Bytes;
use serde_json::{Value, json};
use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use support::remote::{
    SECRET, forwarded, forwarded_with, host, host_answered, host_with, menu_catalog, platform,
    shop_catalog,
};
use support::{HandleBytes, Lines, eventually, get, json_of};
use viewdat::{
    App, Ctx, Error, ForwardTarget, Mode, Op, PublishedBatch, Remote, SectionDef, Validate, node,
    ops, section, server, sign_batch, verify_signature,
};

#[tokio::test]
async fn publishes_a_platforms_signed_batches_on_the_hosts_channel_rewritten() {
    let h = host(&platform(None, false));
    let got: Arc<Mutex<Vec<PublishedBatch>>> = Arc::default();
    let sink = got.clone();
    let _unlisten = h
        .backend()
        .listen(
            "acme/menu:5",
            Arc::new(move |b| sink.lock().unwrap().push(b)),
        )
        .await
        .unwrap();
    let posts = Arc::new(Mutex::new(0));
    let (to_host, count) = (h.clone(), posts.clone());
    let plat = App::new(menu_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .forward_publishes(
            ForwardTarget::new(
                "https://shop.test/_viewdat/remote/acme/publish",
                "k1",
                SECRET,
            )
            .channels(["menu:*"])
            .path(|c: &str| format!("/menu/{}", &c[5..]))
            .transport(move |req: http::Request<Bytes>| {
                let (h, count) = (to_host.clone(), count.clone());
                async move {
                    *count.lock().unwrap() += 1;
                    let res = h.handle_bytes(req).await;
                    assert_eq!(res.status(), 204);
                    Ok::<_, Infallible>(res)
                }
            }),
        )
        .build();
    plat.publish(
        "menu:5",
        vec![
            Op::from(ops::update("i1").prop("label", "Sold out")),
            ops::replace(
                node("MenuItem")
                    .with_id("i2")
                    .with_on("press", server("menu.add").arg("sku", "x")),
            )
            .into(),
        ],
    )
    .await
    .unwrap();
    // Not a channel the host takes.
    plat.publish("other", vec![ops::remove("i1")])
        .await
        .unwrap();
    // Forwarding runs in a task of its own: publish doesn't wait for the host.
    eventually("a post", || async { !got.lock().unwrap().is_empty() }).await;
    assert_eq!(*posts.lock().unwrap(), 1);
    let got = got.lock().unwrap();
    assert_eq!(got.len(), 1);
    let published: Value = serde_json::from_str(&got[0].ops).unwrap();
    assert_eq!(
        published,
        json!([
            { "op": "update", "id": "acme/i1", "props": { "label": "Sold out" } },
            { "op": "replace", "id": "acme/i2", "node": {
                "type": "MenuItem", "id": "acme/i2",
                "on": { "press": { "do": "server", "event": "acme/menu.add", "args": { "sku": "x" }, "sectionId": "/menu/5" } }
            } }
        ])
    );
}

#[tokio::test]
async fn forwards_a_channels_batches_in_order() {
    let started: Arc<Mutex<Vec<String>>> = Arc::default();
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    let (log, open) = (started.clone(), gate.clone());
    let plat = App::new(menu_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .forward_publishes(
            ForwardTarget::new("https://shop.test/publish", "k1", SECRET).transport(
                move |req: http::Request<Bytes>| {
                    let b: Value = serde_json::from_slice(req.body()).unwrap();
                    log.lock().unwrap().push(format!(
                        "{} {}",
                        b["channel"].as_str().unwrap(),
                        b["ops"][0]["id"].as_str().unwrap()
                    ));
                    let open = open.clone();
                    async move {
                        open.acquire().await.unwrap().forget();
                        Ok::<_, Infallible>(http::Response::new(Bytes::new()))
                    }
                },
            ),
        )
        .build();
    for (channel, id) in [("a", "1"), ("a", "2"), ("b", "3")] {
        plat.publish(channel, vec![ops::remove(id)]).await.unwrap();
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    let mut first = started.lock().unwrap().clone();
    first.sort();
    assert_eq!(first, ["a 1", "b 3"]);
    gate.add_permits(3);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(started.lock().unwrap()[2..], ["a 2"]);
}

#[tokio::test]
async fn a_panic_while_a_batch_is_forwarded_is_logged_and_the_next_batch_goes_out() {
    let (lines, posts) = (Lines::default(), Arc::new(Mutex::new(Vec::new())));
    let sent = posts.clone();
    let plat = App::new(menu_catalog())
        .mode(Mode::Production)
        .logger(lines.clone())
        .section(
            "broken",
            SectionDef::new(|_ctx: Ctx| async {
                if true {
                    panic!("boom");
                }
                Ok::<_, Error>(node("MenuItem"))
            }),
        )
        .forward_publishes(
            ForwardTarget::new("https://shop.test/publish", "k1", SECRET)
                .path(|channel: &str| channel.strip_prefix("menu:").unwrap().to_owned())
                .transport(move |req: http::Request<Bytes>| {
                    sent.lock().unwrap().push(req.into_body());
                    async { Ok::<_, Infallible>(http::Response::new(Bytes::new())) }
                }),
        )
        .build();
    plat.publish("not a menu", vec![ops::remove("i1")])
        .await
        .unwrap();
    let broken = ops::replace_with("i1", section("broken", ()));
    plat.publish("menu:5", vec![broken]).await.unwrap();
    plat.publish("menu:5", vec![ops::remove("i2")])
        .await
        .unwrap();
    eventually("the second batch", || async {
        !posts.lock().unwrap().is_empty()
    })
    .await;
    let posts = posts.lock().unwrap();
    assert_eq!(posts.len(), 1);
    let ops = serde_json::from_slice::<Value>(&posts[0]).unwrap()["ops"].clone();
    assert_eq!(ops, json!([{ "op": "remove", "id": "i2" }]));
    let log = lines.joined();
    for of in ["\"not a menu\" to https://shop.test/publish", "\"menu:5\""] {
        let logged = format!("forwarding a batch of {of} failed: ");
        let line = log.lines().find(|l| l.contains(&logged));
        assert!(line.is_some_and(|l| l.ends_with("it panicked")), "{log}");
    }
}

#[tokio::test]
async fn a_forwarded_batch_carries_what_its_own_remote_sections_add() {
    let posted: Arc<Mutex<Vec<Value>>> = Arc::default();
    let log = posted.clone();
    // The shop shows the menu's view as a section, and forwards its batches to a mall that shows the shop's.
    let shop = host_with(&platform(None, false), |a| {
        a.forward_publishes(
            ForwardTarget::new("https://mall.test/publish", "k1", SECRET).transport(
                move |req: http::Request<Bytes>| {
                    let body = serde_json::from_slice(req.body()).unwrap();
                    log.lock().unwrap().push(body);
                    async { Ok::<_, Infallible>(http::Response::new(Bytes::new())) }
                },
            ),
        )
    });
    let menu = section("menu", json!({ "store": "5" })).with_id("menu");
    shop.publish("home", vec![ops::insert("page", [menu])])
        .await
        .unwrap();
    eventually("a post", || async { !posted.lock().unwrap().is_empty() }).await;
    let posted = posted.lock().unwrap();
    assert_eq!(posted.len(), 1);
    let ops = posted[0]["ops"].as_array().unwrap();
    assert_eq!(ops.len(), 3, "{ops:?}");
    let list = &ops[0]["nodes"][0];
    assert_eq!(
        (&ops[0]["op"], &list["type"]),
        (&json!("insert"), &json!("MenuList"))
    );
    assert_eq!(
        list["children"][0]["props"]["label"],
        json!({ "$state": "acme/label" })
    );
    assert_eq!(
        ops[1..],
        [
            json!({ "op": "setState", "values": { "acme/label": "Tea (5)" } }),
            json!({ "op": "subscribe", "channel": "acme/menu:5" }),
        ]
    );
}

#[tokio::test]
async fn a_forwarded_batch_is_validated_as_the_apps_other_output_is() {
    for (validate, reports) in [(Validate::Always, 1), (Validate::Never, 0)] {
        let lines = Lines::default();
        let posted = Arc::new(AtomicBool::new(false));
        let done = posted.clone();
        let app = App::new(menu_catalog())
            .mode(Mode::Production)
            .logger(lines.clone())
            .validate_output(validate)
            .forward_publishes(
                ForwardTarget::new("https://shop.test/publish", "k1", SECRET).transport(
                    move |_: http::Request<Bytes>| {
                        done.store(true, Ordering::SeqCst);
                        async { Ok::<_, Infallible>(http::Response::new(Bytes::new())) }
                    },
                ),
            )
            .build();
        let wrong = node("MenuItem").with_id("i9").with_prop("label", 5);
        app.publish("menu:5", vec![ops::insert("list", [wrong])])
            .await
            .unwrap();
        eventually("a post", || async { posted.load(Ordering::SeqCst) }).await;
        let log = lines.joined();
        assert_eq!(log.matches("invalid output").count(), reports, "{log}");
    }
}

#[tokio::test]
async fn refuses_forwarded_batches_with_a_bad_path_a_long_channel_or_a_large_body() {
    let h = host_answered(200, &[], json!({}));
    let send = async |body: Value| h.handle_bytes(forwarded(&body, SystemTime::now())).await;
    let bad_path = send(json!({ "channel": "menu:5", "ops": [], "path": "/../x" })).await;
    assert_eq!(bad_path.status(), 400);
    assert_eq!(json_of(&bad_path)["error"]["code"], "invalid_request");
    let long = send(json!({ "channel": "c".repeat(252), "ops": [] })).await;
    assert_eq!(long.status(), 400);
    let fits = send(json!({ "channel": "c".repeat(251), "ops": [] })).await;
    assert_eq!(fits.status(), 204);
    let large = send(json!({ "channel": "menu:5", "ops": [], "pad": "x".repeat(5000) })).await;
    assert_eq!(large.status(), 413);
}

#[tokio::test]
async fn refuses_a_batch_with_a_bad_or_old_signature() {
    let h = host(&platform(None, false));
    let body = json!({ "channel": "menu:5", "ops": [] }).to_string();
    let send = async |sig: String| h.handle_bytes(forwarded_with(&sig, body.clone())).await;
    let now = SystemTime::now();
    let wrong = send(sign_batch(
        body.as_bytes(),
        "k1",
        &SECRET.replace("test", "wrong"),
        now,
    ))
    .await;
    assert_eq!(wrong.status(), 401);
    assert_eq!(json_of(&wrong)["error"]["code"], "invalid_signature");
    let old = send(sign_batch(
        body.as_bytes(),
        "k1",
        SECRET,
        now - Duration::from_secs(600),
    ))
    .await;
    assert_eq!(old.status(), 401);
    let ok = send(sign_batch(body.as_bytes(), "k1", SECRET, now)).await;
    assert_eq!(ok.status(), 204);
    let get = h
        .handle_bytes(get("/_viewdat/remote/acme/publish", &[]))
        .await;
    assert_eq!(get.status(), 405);
}

#[tokio::test]
async fn publish_keys_follow_the_rule_of_seal_keys() {
    // The message of the panic, or `None` when the keys are taken.
    fn refusal(make: impl FnOnce() + std::panic::UnwindSafe) -> Option<String> {
        let p = std::panic::catch_unwind(make).err()?;
        Some(*p.downcast::<String>().expect("a message"))
    }
    fn remote(keys: &[(&str, &str)]) -> Option<String> {
        let keys: Vec<(String, String)> = keys
            .iter()
            .map(|(k, s)| (k.to_string(), s.to_string()))
            .collect();
        refusal(|| {
            let _ = Remote::new("acme", "https://menu.acme.test", "acme-menu").publish_keys(keys);
        })
    }
    fn target(kid: &str, secret: &str) -> Option<String> {
        refusal(|| {
            let _ = ForwardTarget::new("https://shop.test/publish", kid, secret);
        })
    }
    let (short, two_byte, long) = (&SECRET[..31], "é".repeat(16), "x".repeat(33));
    let (bad_kid, bad_secret) = (
        "its kid must be 1 to 32 of A-Za-z0-9_-",
        "its secret must be at least 32 bytes (UTF-8)",
    );
    for (kid, secret, why) in [
        ("k1", "", bad_secret),
        ("k1", short, bad_secret),
        ("k1", &"é".repeat(15), bad_secret),
        ("", SECRET, bad_kid),
        ("a.b", SECRET, bad_kid),
        ("é", SECRET, bad_kid),
        (&long, SECRET, bad_kid),
        // The two the wrong way round, so the `kid` is the secret: one that isn't a `kid`, and one that could be.
        ("the+secret/in+the/place+of+the+id=", "k1", bad_kid),
        ("0123456789abcdef0123456789abcdef", "k1", bad_secret),
    ] {
        // The whole message: neither of the two is in it.
        assert_eq!(
            remote(&[(kid, secret)]),
            Some(format!("viewdat: publish key 1: {why}"))
        );
        assert_eq!(
            remote(&[("ok", SECRET), (kid, secret)]),
            Some(format!("viewdat: publish key 2: {why}"))
        );
        assert_eq!(
            target(kid, secret),
            Some(format!("viewdat: publish key: {why}"))
        );
    }
    assert_eq!(
        remote(&[("k1", SECRET), ("k2", SECRET), ("k1", &two_byte)]).as_deref(),
        Some("viewdat: publish key 3: its kid \"k1\" is used twice")
    );
    assert_eq!(remote(&[("k1", &two_byte), ("k_1-A", SECRET)]), None);
    assert_eq!(target("k1", &two_byte), None);
    // A remote without keys is allowed, and takes no batch.
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .remote(Remote::new("acme", "https://menu.acme.test", "acme-menu"))
        .build();
    let batch = json!({ "channel": "menu:5", "ops": [] });
    let batch = forwarded(&batch, SystemTime::now());
    let res = app.handle_bytes(batch).await;
    assert_eq!(res.status(), 401);
}

#[test]
fn signs_and_verifies_batches() {
    let key = [("k1", SECRET)];
    let at = SystemTime::UNIX_EPOCH + Duration::from_secs(1_766_000_000);
    let later = at + Duration::from_secs(100);
    let sig = sign_batch(b"{}", "k1", SECRET, at);
    assert!(verify_signature(Some(&sig), b"{}", &key, later));
    assert!(!verify_signature(Some(&sig), b"{ }", &key, later));
    assert!(!verify_signature(
        Some(&sig),
        b"{}",
        &[("k2", SECRET)],
        later
    ));
}
