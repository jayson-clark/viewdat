#![cfg(feature = "remote")]
//! Remote sections (sections §8): two apps in one process, a platform and a host whose requests to the
//! platform go straight into the platform app; and the remote conformance fixtures.

mod support;

use bytes::Bytes;
use futures::future::BoxFuture;
use serde::Deserialize;
use serde_json::{Value, json};
use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use support::{HandleBytes, Lines, fixtures};
use viewdat::__private::{Rewriter, is_platform_path, jcs, split_section_id};
use viewdat::{
    App, AppHandle, Catalog, Ctx, Dimension, Document, Error, ForwardTarget, Mode, Op,
    PublishedBatch, Remote, Route, SectionDef, Validate, node, ops, sealed, section, server,
    sign_batch, state, verify_signature,
};

const SECRET: &str = "remote-test-secret-0123456789abcdef0123456789";

fn menu_catalog() -> Catalog {
    Catalog::from_value(json!({
        "name": "acme-menu", "version": 3, "minProtocol": "1.0",
        "components": {
            "MenuList": { "since": 1, "props": { "type": "object", "properties": {} }, "children": true },
            "MenuItem": {
                "since": 2,
                "props": { "type": "object", "properties": { "label": { "type": "string" } } },
                "events": { "press": { "since": 2 } },
                "children": false
            }
        }
    }))
    .unwrap()
}

/// The host's catalog: acme-menu@3 adopted at shop@2.
fn shop_catalog() -> Catalog {
    Catalog::from_value(json!({
        "name": "shop", "version": 5, "minProtocol": "1.0",
        "components": {
            "Page": { "since": 1, "props": { "type": "object", "properties": {} }, "children": true },
            "MenuList": { "since": 2, "props": { "type": "object", "properties": {} }, "children": true },
            "MenuItem": {
                "since": 2,
                "props": { "type": "object", "properties": { "label": { "type": "string" } } },
                "events": { "press": { "since": 2 } },
                "children": false
            }
        },
        "parts": { "acme-menu": { "3": 2 } }
    }))
    .unwrap()
}

#[derive(Deserialize)]
struct Add {
    sku: String,
}
#[derive(Deserialize)]
struct Note {
    note: Option<String>,
}
#[derive(Deserialize)]
struct Buy {
    cents: u32,
}

type Transport = Arc<
    dyn Fn(http::Request<Bytes>) -> BoxFuture<'static, Result<http::Response<Bytes>, Infallible>>
        + Send
        + Sync,
>;

/// What the platform received: each request's headers and JSON body.
type Seen = Arc<Mutex<Vec<(http::HeaderMap, Option<Value>)>>>;

/// A platform app, and the transport that routes the host's requests into it.
struct Platform {
    transport: Transport,
    /// What the platform received: each request's headers and JSON body.
    seen: Seen,
    /// The next request is answered `503` with `Cache-Control: no-store`, without reaching the platform.
    fail_next: Arc<AtomicBool>,
}

impl Platform {
    fn transport(
        &self,
    ) -> impl Fn(
        http::Request<Bytes>,
    ) -> BoxFuture<'static, Result<http::Response<Bytes>, Infallible>>
    + Send
    + Sync
    + 'static {
        let t = self.transport.clone();
        move |req| t(req)
    }
}

fn platform(cache: Option<&str>, empty: bool) -> Platform {
    let mut route = Route::new(move |ctx: Ctx| async move {
        if empty {
            return Document::empty();
        }
        let store = ctx.param("store").unwrap_or_default().to_owned();
        Document::new(
            node("MenuList")
                .with_id("list")
                .with_child(
                    node("MenuItem")
                        .with_id("i1")
                        .with_prop("label", state("label"))
                        .with_on(
                            "press",
                            server("menu.add")
                                .arg("sku", "tea")
                                .pending("adding")
                                .send(["note"]),
                        ),
                )
                .with_child(
                    node("MenuItem")
                        .with_id("i2")
                        .with_on("press", server("menu.buy").arg("cents", 300).seal()),
                ),
        )
        .with_state("label", format!("Tea ({store})"))
        .with_channel(format!("menu:{store}"))
    })
    .varies([Dimension::Locale, Dimension::Catalog])
    .event("menu.add", |ctx: Ctx, a: Add| async move {
        let note: Note = ctx.state()?;
        Ok::<_, Error>(vec![
            Op::from(ops::update("i1").prop(
                "label",
                format!("{} added {}", a.sku, note.note.unwrap_or_default()),
            )),
            ops::set_state(json!({ "adding": false })),
        ])
    });
    if let Some(c) = cache {
        route = route.cache(c);
    }
    let app = App::new(menu_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .seal_keys([("p1", SECRET)])
        .view(
            "/menu/:store",
            route.event(
                "menu.buy",
                sealed(|_ctx: Ctx, b: Buy| async move {
                    if b.cents > 100 {
                        return Err(Error::new("menu.sold_out")
                            .with_status(409)
                            .with_message("Sold out")
                            .with_ops([ops::remove("i2")]));
                    }
                    Ok(Vec::<Op>::new())
                }),
            ),
        )
        .build();
    let seen: Seen = Arc::default();
    let fail_next = Arc::new(AtomicBool::new(false));
    let (log, fail) = (seen.clone(), fail_next.clone());
    let transport: Transport = Arc::new(move |req: http::Request<Bytes>| {
        let (app, log, fail) = (app.clone(), log.clone(), fail.clone());
        Box::pin(async move {
            if fail.swap(false, Ordering::SeqCst) {
                let mut res = http::Response::new(Bytes::from_static(b"down"));
                *res.status_mut() = http::StatusCode::SERVICE_UNAVAILABLE;
                res.headers_mut()
                    .insert("cache-control", http::HeaderValue::from_static("no-store"));
                return Ok(res);
            }
            let body =
                (!req.body().is_empty()).then(|| serde_json::from_slice(req.body()).unwrap());
            log.lock().unwrap().push((req.headers().clone(), body));
            Ok(app.handle_bytes(req).await)
        })
    });
    Platform {
        transport,
        seen,
        fail_next,
    }
}

#[derive(Deserialize)]
struct Store {
    store: String,
}

fn host_with(p: &Platform, extra: impl FnOnce(App) -> App) -> AppHandle {
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu")
        .headers(|_ctx: Ctx| async { Ok(vec![("Authorization", "Bearer visitor-token")]) })
        .publish_keys([("k1", SECRET)])
        .transport(p.transport());
    let menu = acme.clone();
    let app = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .remote(acme)
        .section(
            "menu",
            SectionDef::new(move |ctx: Ctx, p: Store| {
                let menu = menu.clone();
                async move { menu.view(&ctx, &format!("/menu/{}", p.store)).await }
            }),
        )
        .view(
            "/home",
            Route::new(|_ctx: Ctx| async {
                Document::new(
                    node("Page")
                        .with_id("page")
                        .with_child(section("menu", json!({ "store": "5" })).with_id("menu")),
                )
            })
            .varies([Dimension::Locale, Dimension::Catalog])
            .cache("max-age=300"),
        );
    extra(app).build()
}

fn host(p: &Platform) -> AppHandle {
    host_with(p, |a| a)
}

fn get(path: &str, catalog: &str) -> http::Request<Bytes> {
    http::Request::get(path)
        .header("Viewdat-Protocol", "1.0")
        .header("Viewdat-Locale", "en")
        .header("Viewdat-Catalog", catalog)
        .body(Bytes::new())
        .unwrap()
}

fn get_home(catalog: &str) -> http::Request<Bytes> {
    get("/home", catalog)
}

fn post(body: Value, idempotency_key: Option<&str>) -> http::Request<Bytes> {
    let mut r = http::Request::post("/home")
        .header("Viewdat-Protocol", "1.0")
        .header("Viewdat-Locale", "en")
        .header("Viewdat-Catalog", "shop@5")
        .header("Content-Type", "application/json");
    if let Some(k) = idempotency_key {
        r = r.header("Viewdat-Idempotency-Key", k);
    }
    r.body(Bytes::from(body.to_string())).unwrap()
}

fn json_of(res: &http::Response<Bytes>) -> Value {
    serde_json::from_slice(res.body()).unwrap()
}

fn header<'a>(res: &'a http::Response<Bytes>, name: &str) -> &'a str {
    res.headers()
        .get(name)
        .map(|v| v.to_str().unwrap())
        .unwrap_or_default()
}

#[tokio::test]
async fn shows_a_platform_view_as_a_section_in_the_remotes_namespace() {
    let p = platform(Some("max-age=60"), false);
    let res = host(&p).handle_bytes(get_home("shop@5")).await;
    assert_eq!(res.status(), 200);
    assert_eq!(header(&res, "cache-control"), "max-age=60");
    let doc = json_of(&res);
    assert_eq!(doc["state"], json!({ "acme/label": "Tea (5)" }));
    assert_eq!(doc["channels"], json!(["acme/menu:5"]));
    let list = &doc["root"]["children"][0];
    assert_eq!(list["id"], "acme/list");
    assert_eq!(
        list["children"][0],
        json!({
            "type": "MenuItem",
            "id": "acme/i1",
            "props": { "label": { "$state": "acme/label" } },
            "on": { "press": {
                "do": "server", "event": "acme/menu.add", "args": { "sku": "tea" },
                "send": ["acme/note"], "pending": "acme/adding", "sectionId": "/menu/5"
            } }
        })
    );
    assert!(
        list["children"][1]["on"]["press"]["sealed"]
            .as_str()
            .unwrap()
            .starts_with("p1.")
    );
    // The platform got the visitor's context, the part version shop@5 contains, and the identity hook's header.
    let seen = p.seen.lock().unwrap();
    let h = &seen[0].0;
    assert_eq!(h["viewdat-catalog"], "acme-menu@3");
    assert_eq!(h["viewdat-locale"], "en");
    assert_eq!(h["authorization"], "Bearer visitor-token");
    assert_eq!(h["accept"], "application/vnd.viewdat+json");
}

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
async fn shows_nothing_for_an_empty_platform_view_or_an_app_version_without_the_part() {
    let p = platform(None, true);
    let doc = json_of(&host(&p).handle_bytes(get_home("shop@5")).await);
    assert_eq!(doc["root"]["id"], "page");
    assert!(doc["root"].get("children").is_none());

    let q = platform(None, false);
    let old = json_of(&host(&q).handle_bytes(get_home("shop@1")).await);
    assert!(old["root"].get("children").is_none());
    assert!(q.seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn is_no_more_shareable_than_the_platforms_answer() {
    let no_store = host(&platform(Some("no-store"), false))
        .handle_bytes(get_home("shop@5"))
        .await;
    assert_eq!(header(&no_store, "cache-control"), "no-store");
    let revalidated = host(&platform(None, false))
        .handle_bytes(get_home("shop@5"))
        .await;
    assert_eq!(header(&revalidated, "cache-control"), "no-cache");
}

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
    for _ in 0..100 {
        if !got.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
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
    for _ in 0..100 {
        if !posted.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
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
        for _ in 0..100 {
            if posted.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(posted.load(Ordering::SeqCst));
        let log = lines.joined();
        assert_eq!(log.matches("invalid output").count(), reports, "{log}");
    }
}

#[tokio::test]
async fn refuses_a_batch_with_a_bad_or_old_signature() {
    let h = host(&platform(None, false));
    let body = json!({ "channel": "menu:5", "ops": [] }).to_string();
    let send = |sig: String| {
        let (h, body) = (h.clone(), body.clone());
        async move {
            h.handle_bytes(
                http::Request::post("/_viewdat/remote/acme/publish")
                    .header("Content-Type", "application/json")
                    .header("Viewdat-Signature", sig)
                    .body(Bytes::from(body))
                    .unwrap(),
            )
            .await
        }
    };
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
        .handle_bytes(
            http::Request::get("/_viewdat/remote/acme/publish")
                .body(Bytes::new())
                .unwrap(),
        )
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
    let body = json!({ "channel": "menu:5", "ops": [] }).to_string();
    let sig = sign_batch(body.as_bytes(), "k1", SECRET, SystemTime::now());
    let res = app
        .handle_bytes(
            http::Request::post("/_viewdat/remote/acme/publish")
                .header("Viewdat-Signature", sig)
                .body(Bytes::from(body))
                .unwrap(),
        )
        .await;
    assert_eq!(res.status(), 401);
}

// ── Nothing to show, failures, and varies ───────────────────────────────────

fn host_varying(p: &Platform, mode: Mode) -> AppHandle {
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(p.transport());
    let menu = acme.clone();
    let menu_ref = || {
        section("menu", json!({ "store": "5" }))
            .with_id("menu")
            .with_fallback(node("Page").with_id("menu"))
    };
    App::new(shop_catalog())
        .mode(mode)
        .logger(Lines::default())
        .remote(acme)
        // Declares that it varies on nothing of its own: what the platform's answer varies on is added.
        .section(
            "menu",
            SectionDef::new(move |ctx: Ctx, p: Store| {
                let menu = menu.clone();
                async move { menu.view(&ctx, &format!("/menu/{}", p.store)).await }
            })
            .varies([]),
        )
        .view(
            "/whole",
            Route::new(|_ctx: Ctx| async {
                Document::new(section("menu", json!({ "store": "5" })))
            })
            .varies([Dimension::Catalog]),
        )
        .view(
            "/home",
            Route::new(move |_ctx: Ctx| async move {
                Document::new(node("Page").with_id("page").with_child(menu_ref()))
            })
            .varies([Dimension::Catalog])
            .cache("max-age=300")
            .event("reload", |_ctx: Ctx| async {
                vec![ops::replace(
                    section("menu", json!({ "store": "5" })).with_id("menu"),
                )]
            }),
        )
        .build()
}

#[tokio::test]
async fn a_root_section_with_nothing_to_show_makes_the_view_empty() {
    for mode in [Mode::Production, Mode::Development] {
        let res = host_varying(&platform(None, true), mode)
            .handle_bytes(get("/whole", "shop@5"))
            .await;
        assert_eq!(res.status(), 204, "{mode:?}");
    }
}

#[tokio::test]
async fn re_rendering_a_section_that_now_has_nothing_to_show_removes_it() {
    let res = host_varying(&platform(None, true), Mode::Production)
        .handle_bytes(post(json!({ "event": "reload" }), None))
        .await;
    assert_eq!(
        json_of(&res),
        json!({ "ops": [{ "op": "remove", "id": "menu", "ifExists": true }] })
    );
}

#[tokio::test]
async fn reading_the_visitors_context_for_the_platform_is_not_an_undeclared_read() {
    let res = host_varying(&platform(None, false), Mode::Development)
        .handle_bytes(get_home("shop@5"))
        .await;
    assert_eq!(res.status(), 200, "{}", String::from_utf8_lossy(res.body()));
    assert!(
        header(&res, "vary")
            .to_ascii_lowercase()
            .contains("viewdat-locale")
    );
}

#[tokio::test]
async fn a_failed_platform_answer_uses_the_fallback_and_leaves_the_hosts_caching_alone() {
    let p = platform(Some("no-store"), false);
    p.fail_next.store(true, Ordering::SeqCst);
    let res = host_varying(&p, Mode::Production)
        .handle_bytes(get_home("shop@5"))
        .await;
    assert_eq!(res.status(), 200);
    assert_eq!(header(&res, "cache-control"), "max-age=300");
    assert_eq!(
        json_of(&res)["root"]["children"][0],
        json!({ "type": "Page", "id": "menu" })
    );
}

// ── Answers the host refuses (sections §8.1, §8.3, §8.4) ────────────────────

/// A host whose platform answers every request with `status` and `body` (and `headers`).
fn host_answered(status: u16, headers: &[(&str, &str)], body: Value) -> AppHandle {
    let headers: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu")
        .publish_keys([("k1", SECRET)])
        .transport(move |_req: http::Request<Bytes>| {
            let mut res = http::Response::new(Bytes::from(body.to_string()));
            *res.status_mut() = http::StatusCode::from_u16(status).unwrap();
            for (k, v) in &headers {
                res.headers_mut().insert(
                    http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                    http::HeaderValue::from_str(v).unwrap(),
                );
            }
            async move { Ok::<_, Infallible>(res) }
        });
    let menu = acme.clone();
    App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .max_body_bytes(4096)
        .remote(acme)
        .section(
            "menu",
            SectionDef::new(move |ctx: Ctx, p: Store| {
                let menu = menu.clone();
                async move { menu.view(&ctx, &p.store).await }
            }),
        )
        .view(
            "/home",
            Route::new(|ctx: Ctx| async move {
                let store = ctx.query("at").unwrap_or("/menu/5").to_owned();
                Document::new(
                    node("Page").with_id("page").with_child(
                        section("menu", json!({ "store": store }))
                            .with_id("menu")
                            .with_fallback(node("Page").with_id("fb")),
                    ),
                )
            }),
        )
        .build()
}

async fn shown(h: &AppHandle, path: &str) -> Value {
    let res = h.handle_bytes(get(path, "shop@5")).await;
    assert_eq!(res.status(), 200, "{}", String::from_utf8_lossy(res.body()));
    json_of(&res)["root"]["children"][0].clone()
}

#[tokio::test]
async fn falls_back_when_the_platform_document_isnt_one_the_host_can_show() {
    let item = json!({ "type": "MenuItem", "id": "i1" });
    let fallback = json!({ "type": "Page", "id": "fb" });
    // A root that isn't a node (a section reference of the host's).
    let h = host_answered(
        200,
        &[],
        json!({ "root": { "section": "menu", "params": {} } }),
    );
    assert_eq!(shown(&h, "/home").await, fallback);
    // A document path that isn't a platform path.
    let h = host_answered(200, &[], json!({ "root": item, "path": "/a/../admin" }));
    assert_eq!(shown(&h, "/home").await, fallback);
    // A redirect.
    let h = host_answered(302, &[("location", "https://evil.test/")], json!({}));
    assert_eq!(shown(&h, "/home").await, fallback);
    // A path argument that isn't a platform path.
    let h = host_answered(200, &[], json!({ "root": item }));
    assert_eq!(shown(&h, "/home?at=/menu/%2e%2e/x").await, fallback);
    assert_eq!(shown(&h, "/home").await["id"], "acme/i1");
}

#[tokio::test]
async fn a_vary_the_host_cant_name_makes_its_response_unshareable() {
    let item = json!({ "root": { "type": "MenuItem", "id": "i1" } });
    for (vary, expected) in [("*", true), ("Accept, Origin", false)] {
        let h = host_answered(
            200,
            &[("cache-control", "max-age=60"), ("vary", vary)],
            item.clone(),
        );
        let res = h.handle_bytes(get("/home", "shop@5")).await;
        assert_eq!(header(&res, "cache-control").contains("no-store"), expected);
    }
}

#[tokio::test]
async fn malformed_output_uses_the_fallback_and_the_host_never_seals_for_the_platform() {
    let item = |press: Value| json!({ "root": { "type": "MenuItem", "id": "i1", "on": { "press": press } } });
    for press in [
        json!(5),
        json!({}),
        json!({ "do": "sequence", "actions": { "length": 1, "0": { "do": "back" } } }),
    ] {
        let h = host_answered(200, &[("cache-control", "no-store")], item(press));
        let res = h.handle_bytes(get("/home", "shop@5")).await;
        assert_eq!(res.status(), 200);
        assert_ne!(header(&res, "cache-control"), "no-store");
        assert_eq!(
            json_of(&res)["root"]["children"][0],
            json!({ "type": "Page", "id": "fb" })
        );
    }
    // This host has no seal keys, so sealing would fail the page.
    let press = json!({ "do": "server", "event": "x", "args": { "n": 1 }, "seal": true });
    let h = host_answered(200, &[], item(press));
    assert_eq!(
        shown(&h, "/home").await["on"]["press"],
        json!({ "do": "server", "event": "acme/x", "args": { "n": 1 }, "sectionId": "/menu/5" })
    );
}

#[tokio::test]
async fn a_remote_not_registered_with_the_app_fails_its_section() {
    let stray = Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
        |_req: http::Request<Bytes>| async {
            Ok::<_, Infallible>(http::Response::new(Bytes::from_static(b"{\"root\":null}")))
        },
    );
    let h = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .section(
            "menu",
            SectionDef::new(move |ctx: Ctx| {
                let stray = stray.clone();
                async move { stray.view(&ctx, "/menu/5").await }
            }),
        )
        .view(
            "/home",
            Route::new(|_ctx: Ctx| async {
                Document::new(node("Page").with_id("page").with_child(
                    section("menu", json!({})).with_fallback(node("Page").with_id("fb")),
                ))
            }),
        )
        .build();
    let res = h.handle_bytes(get_home("shop@5")).await;
    assert_eq!(json_of(&res)["root"]["children"][0]["id"], "fb");
}

fn event(sid: &str) -> Value {
    json!({ "event": "acme/menu.add", "args": { "sku": "tea" }, "sectionId": sid })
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
async fn refuses_forwarded_batches_with_a_bad_path_a_long_channel_or_a_large_body() {
    let h = host_answered(200, &[], json!({}));
    let send = |body: String| {
        let h = h.clone();
        async move {
            let sig = sign_batch(body.as_bytes(), "k1", SECRET, SystemTime::now());
            h.handle_bytes(
                http::Request::post("/_viewdat/remote/acme/publish")
                    .header("Content-Type", "application/json")
                    .header("Viewdat-Signature", sig)
                    .body(Bytes::from(body))
                    .unwrap(),
            )
            .await
        }
    };
    let bad_path =
        send(json!({ "channel": "menu:5", "ops": [], "path": "/../x" }).to_string()).await;
    assert_eq!(bad_path.status(), 400);
    assert_eq!(json_of(&bad_path)["error"]["code"], "invalid_request");
    let long = send(json!({ "channel": "c".repeat(252), "ops": [] }).to_string()).await;
    assert_eq!(long.status(), 400);
    let fits = send(json!({ "channel": "c".repeat(251), "ops": [] }).to_string()).await;
    assert_eq!(fits.status(), 204);
    let large =
        send(json!({ "channel": "menu:5", "ops": [], "pad": "x".repeat(5000) }).to_string()).await;
    assert_eq!(large.status(), 413);
}

// ── What a platform can't do to the host (rc.5 audit) ───────────────────────

/// An op that was rewritten in TypeScript and Python, and then sent as the action it also holds.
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
async fn an_answer_that_isnt_an_object_is_remote_failed_or_a_bad_batch() {
    for body in [json!([]), json!("x"), json!(5)] {
        let h = host_answered(200, &[], body.clone());
        let res = h.handle_bytes(post(event("/menu/5"), None)).await;
        assert_eq!(res.status(), 502, "{body}");
        let sig = sign_batch(body.to_string().as_bytes(), "k1", SECRET, SystemTime::now());
        let batch = http::Request::post("/_viewdat/remote/acme/publish")
            .header("Viewdat-Signature", sig)
            .body(Bytes::from(body.to_string()))
            .unwrap();
        assert_eq!(h.handle_bytes(batch).await.status(), 400, "{body}");
    }
}

#[tokio::test]
async fn what_a_client_refuses_a_page_for_uses_the_fallback() {
    let item = json!({ "type": "MenuItem", "id": "a" });
    for doc in [
        json!({ "root": item, "state": { "x": { "$state": "y" } } }),
        json!({ "root": { "type": "MenuList", "children": [item, item] } }),
    ] {
        let h = host_answered(200, &[], doc);
        assert_eq!(shown(&h, "/home").await["id"], "fb");
    }
}

#[tokio::test]
async fn reads_every_cache_control_line_of_an_answer() {
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
        |_req: http::Request<Bytes>| async {
            let mut res =
                http::Response::new(Bytes::from_static(b"{\"root\":{\"type\":\"MenuItem\"}}"));
            for v in ["max-age=60", "no-store"] {
                res.headers_mut()
                    .append("cache-control", http::HeaderValue::from_static(v));
            }
            Ok::<_, Infallible>(res)
        },
    );
    let h = remote_views(acme, |a| a);
    let res = h.handle_bytes(get("/one", "shop@5")).await;
    assert_eq!(header(&res, "cache-control"), "no-store");
}

/// A host with a view of one remote section (`/one`) and of two (`/two`), and an open channel `page`.
fn remote_views(acme: Remote, extra: impl FnOnce(App) -> App) -> AppHandle {
    let menu = acme.clone();
    let part = |s: &str| {
        section("menu", json!({ "store": s })).with_fallback(node("Page").with_id(format!("fb{s}")))
    };
    let app = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .remote(acme)
        .section(
            "menu",
            SectionDef::new(move |ctx: Ctx, p: Store| {
                let menu = menu.clone();
                async move { menu.view(&ctx, &format!("/menu/{}", p.store)).await }
            })
            .varies([]),
        )
        .view(
            "/one",
            Route::new(move |_ctx: Ctx| async move {
                Document::new(node("Page").with_child(part("5")))
            })
            .varies([])
            .cache("max-age=60"),
        )
        .view(
            "/two",
            Route::new(move |_ctx: Ctx| async move {
                Document::new(node("Page").with_child(part("5")).with_child(part("6")))
            }),
        )
        .channel("page", |_ctx: Ctx, _params: viewdat::ChannelParams| async {
            Ok(true)
        });
    extra(app).build()
}

#[tokio::test]
async fn a_view_using_an_id_of_another_ones_shows_its_fallback() {
    let res = remote_views(
        always(json!({ "root": { "type": "MenuList", "id": "list" } })),
        |a| a,
    )
    .handle_bytes(get("/two", "shop@5"))
    .await;
    let ids: Vec<String> = json_of(&res)["root"]["children"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&"acme/list".to_owned()), "{ids:?}");
    assert!(ids.iter().any(|i| i.starts_with("fb")), "{ids:?}");
}

// ── Ids, limits, and statuses ───────────────────────────────────────────────

#[derive(Deserialize)]
struct At {
    path: String,
}

fn part(name: &str, path: &str) -> viewdat::SectionRef {
    section(name, json!({ "path": path })).with_fallback(node("Page").with_id(format!("fb-{name}")))
}

/// A host whose `/home` shows `children`, with sections that load a view in several ways.
fn host_of(children: Vec<viewdat::SectionRef>) -> AppHandle {
    let items = |n: usize| json!({ "root": { "type": "MenuList", "children": vec![json!({ "type": "MenuItem" }); n] } });
    let answers = Arc::new([
        (
            "/list",
            json!({ "root": { "type": "MenuList", "id": "list" } }),
        ),
        ("/big", items(7000)),
        ("/huge", items(10_000)),
        (
            "/plain",
            json!({ "root": { "type": "Page", "children": [{ "type": "MenuList", "id": "list" }] } }),
        ),
        (
            "/nested",
            json!({ "root": { "type": "Page", "id": "r", "children": [{ "type": "MenuList", "id": "list" }] } }),
        ),
    ]);
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
        move |req: http::Request<Bytes>| {
            let path = req.uri().path();
            let body = &answers.iter().find(|(p, _)| *p == path).unwrap().1;
            let res = http::Response::new(Bytes::from(body.to_string()));
            async move { Ok::<_, Infallible>(res) }
        },
    );
    let load = |times: usize, fails: bool| {
        let acme = acme.clone();
        SectionDef::new(move |ctx: Ctx, p: At| {
            let acme = acme.clone();
            async move {
                for _ in 1..times {
                    acme.view(&ctx, &p.path).await?;
                }
                let shown = acme.view(&ctx, &p.path).await?;
                if fails {
                    return Err(Error::internal("no"));
                }
                Ok(shown)
            }
        })
    };
    App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .section("menu", load(1, false))
        .section("other", load(1, false))
        .section("twice", load(2, false))
        .section("fails", load(1, true))
        .section(
            "wraps",
            SectionDef::new(|ctx: Ctx, p: At| async move {
                let inner = ctx.section("menu", json!({ "path": p.path })).await?;
                Ok::<_, Error>(node("Page").with_id("w").with_children(inner))
            }),
        )
        .view(
            "/home",
            Route::new(move |_ctx: Ctx| {
                let children = children.clone();
                async move { Document::new(node("Page").with_children(children)) }
            })
            .event("directly", |ctx: Ctx| async move {
                Ok::<Vec<viewdat::Op>, Error>(vec![
                    ops::insert("page", vec![direct(&ctx, "menu").await?]).into(),
                    ops::insert("page", vec![direct(&ctx, "other").await?]).into(),
                    ops::set_state(json!({ "a": 1 })),
                ])
            })
            .event("again", |ctx: Ctx| async move {
                let page = |n| node("Page").with_child(n);
                let (a, b) = (direct(&ctx, "menu").await?, direct(&ctx, "other").await?);
                Ok::<Vec<viewdat::Op>, Error>(vec![
                    ops::replace_with("host", page(a)).into(),
                    ops::replace_with("host", page(b)).into(),
                    ops::remove("host").into(),
                    ops::insert("page", vec![direct(&ctx, "menu").await?]).into(),
                ])
            })
            .event("swapDefer", |_ctx: Ctx| async {
                let d = viewdat::defer("d", node("Page"), async { Ok(node("Page")) });
                vec![ops::replace_with("host", d)]
            })
            .event("swapChild", |_ctx: Ctx| async {
                vec![ops::replace_with("acme/list", part("menu", "/plain"))]
            })
            .event("swapChildDirectly", |ctx: Ctx| async move {
                let shown = ctx.section("menu", json!({ "path": "/plain" })).await?;
                Ok::<_, Error>(vec![ops::replace_with("acme/list", shown.expect("a node"))])
            })
            .event("swapDirectly", |ctx: Ctx| async move {
                Ok::<_, Error>(vec![ops::replace_with("host", direct(&ctx, "menu").await?)])
            })
            .event("swapNested", |_ctx: Ctx| async {
                vec![ops::replace_with("acme/list", part("menu", "/nested"))]
            })
            .event("swapTwo", |_ctx: Ctx| async {
                vec![
                    ops::replace_with("a", part("menu", "/list")),
                    ops::replace_with("b", part("other", "/list")),
                ]
            })
            .event("swap", |_ctx: Ctx| async {
                vec![ops::replace_with("host", part("menu", "/list"))]
            })
            .event("both", |_ctx: Ctx| async {
                vec![ops::insert(
                    "page",
                    vec![part("menu", "/list"), part("other", "/list")],
                )]
            }),
        )
        .view(
            "/direct",
            Route::new(|ctx: Ctx| async move {
                let two = [direct(&ctx, "menu").await?, direct(&ctx, "other").await?];
                Ok::<_, Error>(Document::new(node("Page").with_children(two)))
            }),
        )
        .view(
            "/dropped",
            Route::new(|_ctx: Ctx| async {
                let gone =
                    viewdat::defer("x1", node("Page"), async { Ok(part("menu", "/nested")) });
                let kept = viewdat::defer("x2", node("Page"), async {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    Ok(part("other", "/nested"))
                });
                Document::new(
                    node("Page")
                        .with_child(node("Nope").with_child(gone))
                        .with_child(kept),
                )
            }),
        )
        .view(
            "/unencodable",
            Route::new(|_ctx: Ctx| async {
                let shown = async { Ok(node("Nope").with_child(part("menu", "/nested"))) };
                let d = viewdat::defer("u", node("Page"), shown)
                    .with_fallback(part("other", "/nested"));
                Document::new(node("Page").with_child(d))
            }),
        )
        .view(
            "/deferred",
            Route::new({
                let acme = acme.clone();
                move |ctx: Ctx| {
                    let acme = acme.clone();
                    async move {
                        let loaded = async move {
                            let menu = acme.view(&ctx, "/nested").await?;
                            Ok(node("Page").with_children(menu))
                        };
                        let nested = |name| part(name, "/nested");
                        Document::new(
                            node("Page")
                                .with_child(viewdat::defer("d1", nested("menu"), async move {
                                    Ok(nested("other"))
                                }))
                                .with_child(viewdat::defer("d2", node("Page"), async move {
                                    Ok(nested("menu"))
                                }))
                                .with_child(viewdat::defer("d3", node("Page"), loaded)),
                        )
                    }
                }
            }),
        )
        .remote(acme)
        .build()
}

async fn direct(ctx: &Ctx, name: &'static str) -> Result<viewdat::Node, Error> {
    let shown = ctx.section(name, json!({ "path": "/list" })).await?;
    Ok(shown.expect("a node"))
}

/// The lines of a progressive answer.
async fn lines(path: &str) -> Vec<Value> {
    let mut req = get(path, "shop@5");
    let ndjson = http::HeaderValue::from_static("application/vnd.viewdat+ndjson");
    req.headers_mut().insert("accept", ndjson);
    let res = host_of(vec![]).handle_bytes(req).await;
    let body = std::str::from_utf8(res.body()).unwrap();
    body.lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

fn nested(id: &str) -> Value {
    json!({ "type": "Page", "id": id, "children": [{ "type": "MenuList", "id": "acme/list" }] })
}

fn replaced(node: Value) -> Value {
    json!([{ "op": "replace", "id": node["id"], "node": node }])
}

/// The ops `/home` answers `event` with.
async fn sent(event: &str) -> Value {
    let res = host_of(vec![])
        .handle_bytes(post(json!({ "event": event }), None))
        .await;
    json_of(&res)["ops"].clone()
}

/// The id of each child of `/home`, or how many children it has itself.
async fn child_ids(children: Vec<viewdat::SectionRef>) -> Vec<String> {
    let res = host_of(children).handle_bytes(get("/home", "shop@5")).await;
    assert_eq!(res.status(), 200);
    json_of(&res)["root"]["children"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| match c["id"].as_str() {
            Some(id) => id.to_owned(),
            None => c["children"].as_array().unwrap().len().to_string(),
        })
        .collect()
}

#[tokio::test]
async fn counts_the_ids_of_what_is_shown_not_of_what_was_loaded() {
    let one = |name| vec![part(name, "/list")];
    assert_eq!(child_ids(one("twice")).await, ["acme/list"]);
    assert_eq!(
        child_ids(vec![part("fails", "/list"), part("menu", "/list")]).await,
        ["fb-fails", "acme/list"]
    );
    assert_eq!(child_ids(one("wraps")).await, ["w"]);
    // Shown inside another section, its ids are still taken.
    let both = child_ids(vec![part("wraps", "/list"), part("menu", "/list")]).await;
    assert_eq!(both.iter().filter(|i| i.starts_with("fb-")).count(), 1);
}

#[tokio::test]
async fn a_sections_output_takes_the_id_it_replaces_and_an_events_sections_stay_apart() {
    let h = host_of(vec![]);
    let res = h.handle_bytes(post(json!({ "event": "swap" }), None)).await;
    assert_eq!(
        json_of(&res)["ops"],
        json!([{ "op": "replace", "id": "host", "node": { "type": "MenuList", "id": "host" } }])
    );
    let res = h.handle_bytes(post(json!({ "event": "both" }), None)).await;
    let nodes = json_of(&res)["ops"][0]["nodes"].clone();
    let nodes = nodes.as_array().unwrap();
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes.iter().filter(|n| n["id"] == "acme/list").count(), 1);
}

#[tokio::test]
async fn a_replaced_nodes_id_counts_as_the_one_it_is_given() {
    // Its own child has the id already.
    let fallback = json!({ "type": "Page", "id": "acme/list" });
    assert_eq!(sent("swapNested").await, replaced(fallback.clone()));
    // The only id of both is their root's, which they lose.
    let list =
        |id: &str| json!({ "op": "replace", "id": id, "node": { "type": "MenuList", "id": id } });
    assert_eq!(sent("swapTwo").await, json!([list("a"), list("b")]));
    assert_eq!(sent("swapDirectly").await, json!([list("host")]));
    // An output without an id gets it too.
    assert_eq!(sent("swapChild").await, replaced(fallback));
    let node = json!({ "type": "Page", "id": "acme/list", "children": [{ "type": "MenuList" }] });
    assert_eq!(sent("swapChildDirectly").await, replaced(node));
}

#[tokio::test]
async fn a_deferred_node_put_in_place_of_another_gets_its_id() {
    let shown = json!({ "type": "Page", "id": "host" });
    assert_eq!(sent("swapDefer").await, replaced(shown));
}

#[tokio::test]
async fn an_id_is_free_again_when_a_later_op_takes_its_node_away() {
    let ops = sent("again").await;
    let list = json!({ "type": "MenuList", "id": "acme/list" });
    assert_eq!(ops[0]["node"]["children"][0], list);
    assert_eq!(ops[1]["node"]["children"][0], list);
    assert_eq!(ops[3]["nodes"][0], list);
}

#[tokio::test]
async fn a_part_that_isnt_shown_gives_its_ids_back() {
    // The placeholder of `x1` is in a node this app version doesn't have, and what `u` renders is such a node, so its
    // fallback is shown.
    for (path, id) in [("/dropped", "x2"), ("/unencodable", "u")] {
        let lines = lines(path).await;
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert_eq!(lines[1]["ops"], replaced(nested(id)));
    }
}

#[tokio::test]
async fn a_published_batch_with_an_id_twice_is_sent() {
    let list = || node("MenuList").with_id("acme/list");
    let batch = vec![ops::insert("page", vec![list(), list()])];
    host_of(vec![]).publish("page", batch).await.unwrap();
}

#[tokio::test]
async fn a_published_defer_gets_the_id_it_replaces() {
    let h = remote_views(always(json!({})), |a| a);
    let s = h.test().stream().channels(["page"]).await.unwrap();
    s.next().await;
    let d = viewdat::defer("d", node("Page"), async { Ok(node("Page")) });
    h.publish("page", vec![ops::replace_with("host", d)])
        .await
        .unwrap();
    let shown = json!({ "type": "Page", "id": "host" });
    assert_eq!(s.next().await["ops"], replaced(shown));
}

#[tokio::test]
async fn an_id_a_view_or_a_handler_repeats_is_sent_once() {
    let first = json!({ "type": "MenuList", "id": "acme/list" });
    let second = json!({ "type": "MenuList" });
    let res = host_of(vec![]).handle_bytes(get("/direct", "shop@5")).await;
    assert_eq!(json_of(&res)["root"]["children"], json!([first, second]));
    let ops = sent("directly").await;
    assert_eq!(ops[0]["nodes"], json!([first]));
    assert_eq!(ops[1]["nodes"], json!([second]));
    assert_eq!(ops[2]["values"], json!({ "a": 1 }));
}

#[tokio::test]
async fn a_deferred_part_may_have_its_placeholders_ids_and_no_others() {
    let lines = lines("/deferred").await;
    assert_eq!(lines[0]["root"]["children"][0], nested("d1"));
    // The part after its own placeholder has the ids; the others don't: one shows its section's fallback, one stays as
    // it is.
    let mut parts: Vec<Value> = lines[1..].iter().map(|l| l["ops"].clone()).collect();
    parts.sort_by_key(|ops| ops[0]["id"].to_string());
    assert_eq!(
        parts,
        [
            replaced(nested("d1")),
            replaced(json!({ "type": "Page", "id": "d2" }))
        ]
    );
}

#[tokio::test]
async fn limits_what_a_pages_sections_come_to_together() {
    let both = child_ids(vec![part("menu", "/big"), part("other", "/big")]).await;
    assert!(both.contains(&"7000".to_owned()), "{both:?}");
    assert!(both.iter().any(|i| i.starts_with("fb-")), "{both:?}");
    // A view that is refused takes no room.
    let rest = child_ids(vec![part("menu", "/huge"), part("other", "/big")]).await;
    assert_eq!(rest, ["fb-menu", "7000"]);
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
async fn reads_a_header_with_characters_outside_ascii() {
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
        |_req: http::Request<Bytes>| async {
            let mut res =
                http::Response::new(Bytes::from_static(b"{\"root\":{\"type\":\"MenuItem\"}}"));
            let h = res.headers_mut();
            h.insert(
                "vary",
                http::HeaderValue::from_bytes("X-Caf\u{e9}, Viewdat-Locale".as_bytes()).unwrap(),
            );
            h.insert(
                "cache-control",
                http::HeaderValue::from_bytes(b"no-store, x=\xe9").unwrap(),
            );
            Ok::<_, Infallible>(res)
        },
    );
    let res = remote_views(acme, |a| a)
        .handle_bytes(get("/one", "shop@5"))
        .await;
    assert_eq!(header(&res, "cache-control"), "no-store");
    let vary = header(&res, "vary").to_ascii_lowercase();
    assert!(vary.contains("viewdat-locale"), "{vary}");
}

#[tokio::test]
async fn an_auth_hook_may_answer_nobody_and_each_guest_is_rendered_apart() {
    let n = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
        move |_req: http::Request<Bytes>| {
            let who = n.fetch_add(1, Ordering::SeqCst);
            let doc = json!({ "root": { "type": "MenuItem" }, "state": { "who": who } });
            let mut res = http::Response::new(Bytes::from(doc.to_string()));
            res.headers_mut()
                .insert("cache-control", http::HeaderValue::from_static("private"));
            async move { Ok::<_, Infallible>(res) }
        },
    );
    let h = remote_views(acme, |a| {
        a.auth(|ctx: Ctx| async move {
            let user: Option<String> = ctx.header("x-user").map(str::to_owned);
            Ok(user)
        })
        .view(
            "/who",
            Route::new(|ctx: Ctx| async move {
                let who = ctx.identity()?.to_owned();
                assert_eq!(ctx.user_opt::<String>().is_some(), !who.is_empty());
                assert_eq!(ctx.user::<String>().is_ok(), !who.is_empty());
                Ok::<_, Error>(Document::new(node("Page").with_id(format!("u-{who}"))))
            }),
        )
    });
    assert_eq!(
        json_of(&h.handle_bytes(get("/who", "shop@5")).await)["root"]["id"],
        "u-"
    );
    let mut req = get("/who", "shop@5");
    req.headers_mut()
        .insert("x-user", http::HeaderValue::from_static("ann"));
    assert_eq!(json_of(&h.handle_bytes(req).await)["root"]["id"], "u-ann");
    let mut guests = Vec::new();
    for _ in 0..2 {
        let s = h.test().stream().channels(["page"]).await.unwrap();
        s.next().await;
        guests.push(s);
    }
    let menu = section("menu", json!({ "store": "5" })).with_id("menu");
    h.publish("page", vec![ops::replace(menu)]).await.unwrap();
    let mut got = std::collections::HashSet::new();
    for s in &guests {
        got.insert(s.next().await["ops"][1]["values"]["acme/who"].to_string());
    }
    assert_eq!(got.len(), 2, "{got:?}");
}

/// A platform that answers `body` to everything.
fn always(body: Value) -> Remote {
    Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
        move |_req: http::Request<Bytes>| {
            let res = http::Response::new(Bytes::from(body.to_string()));
            async move { Ok::<_, Infallible>(res) }
        },
    )
}

#[tokio::test]
async fn varies_on_the_catalog_without_the_platforms_part() {
    let h = remote_views(always(json!({ "root": { "type": "MenuList" } })), |a| a);
    let res = h.handle_bytes(get("/one", "shop@1")).await;
    assert!(
        header(&res, "vary")
            .to_ascii_lowercase()
            .contains("viewdat-catalog")
    );
    assert!(header(&res, "cache-control").contains("max-age=60"));
}

#[tokio::test]
async fn a_private_answer_in_a_channel_batch_is_rendered_for_each_guest() {
    let n = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
        move |_req: http::Request<Bytes>| {
            let who = n.fetch_add(1, Ordering::SeqCst);
            let doc = json!({ "root": { "type": "MenuItem" }, "state": { "who": who } });
            let mut res = http::Response::new(Bytes::from(doc.to_string()));
            res.headers_mut()
                .insert("cache-control", http::HeaderValue::from_static("private"));
            async move { Ok::<_, Infallible>(res) }
        },
    );
    let h = remote_views(acme, |a| a);
    let mut guests = Vec::new();
    for _ in 0..3 {
        let s = h.test().stream().channels(["page"]).await.unwrap();
        s.next().await;
        guests.push(s);
    }
    for _ in 0..2 {
        h.publish(
            "page",
            vec![ops::replace(
                section("menu", json!({ "store": "5" })).with_id("menu"),
            )],
        )
        .await
        .unwrap();
        let mut got = std::collections::HashSet::new();
        for s in &guests {
            let batch = s.next().await;
            got.insert(batch["ops"][1]["values"]["acme/who"].to_string());
        }
        assert_eq!(got.len(), 3, "{got:?}");
    }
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

// ── Rewriting (sections §8.2) ───────────────────────────────────────────────

#[test]
fn rewrites_ops_and_actions_keeps_literals_and_env_references_and_drops_host_ops() {
    let rw = Rewriter::new("acme", "/menu/5");
    let got = rw.ops(
        json!([
            { "op": "insert", "parent": "list", "at": { "after": "i1" }, "nodes": [{ "type": "MenuItem", "id": "i3", "visible": { "$env": "breakpoint", "eq": "lg" } }] },
            { "op": "move", "id": "i3", "parent": "list", "at": { "before": "i1" } },
            { "op": "setState", "values": { "a": { "$state": "b" }, "c": { "$literal": { "$state": "x" } } } },
            { "op": "subscribe", "channel": "menu:5" },
            { "op": "meta", "values": { "title": "x" } },
            { "op": "theme", "theme": null },
            { "op": "root", "node": null },
            { "op": "run", "action": { "do": "sequence", "actions": [
                { "do": "toggleState", "key": "open" },
                { "do": "refresh", "keep": ["q"] },
                { "do": "apply", "ops": [{ "op": "remove", "id": "i1" }] },
                { "do": "navigate", "to": "/x" }
            ] } }
        ])
        .as_array()
        .unwrap()
        .clone(),
    )
    .unwrap();
    assert_eq!(
        Value::Array(got),
        json!([
            { "op": "insert", "parent": "acme/list", "at": { "after": "acme/i1" }, "nodes": [{ "type": "MenuItem", "id": "acme/i3", "visible": { "$env": "breakpoint", "eq": "lg" } }] },
            { "op": "move", "id": "acme/i3", "parent": "acme/list", "at": { "before": "acme/i1" } },
            { "op": "setState", "values": { "acme/a": { "$state": "acme/b" }, "acme/c": { "$literal": { "$state": "acme/x" } } } },
            { "op": "subscribe", "channel": "acme/menu:5" },
            { "op": "run", "action": { "do": "sequence", "actions": [
                { "do": "toggleState", "key": "acme/open" },
                { "do": "refresh", "keep": ["acme/q"] },
                { "do": "apply", "ops": [{ "op": "remove", "id": "acme/i1" }] },
                { "do": "navigate", "to": "/x" }
            ] } }
        ])
    );
}

#[test]
fn keeps_the_platforms_own_section_id_behind_its_path_and_reads_it_back() {
    let rw = Rewriter::new("acme", "/menu/5");
    let action = json!({
        "do": "server", "event": "e.v", "sectionId": "recs",
        "optimistic": [{ "op": "remove", "id": "i1" }],
        "onError": { "do": "setState", "values": { "err": true } }
    });
    assert_eq!(
        rw.action(action).unwrap(),
        json!({
            "do": "server", "event": "acme/e.v", "sectionId": "/menu/5#recs",
            "optimistic": [{ "op": "remove", "id": "acme/i1" }],
            "onError": { "do": "setState", "values": { "acme/err": true } }
        })
    );
    let e = split_section_id(Some("/menu/5#recs")).unwrap();
    assert_eq!(
        (e.path.as_str(), e.section_id.as_deref()),
        ("/menu/5", Some("recs"))
    );
    let e = split_section_id(Some("/menu/5")).unwrap();
    assert_eq!((e.path.as_str(), e.section_id), ("/menu/5", None));
    for bad in [
        "menu",
        "//evil.test/x",
        "/a\\b",
        "/a\u{0}",
        "/a/../b",
        "/a/%2e%2E",
        "/%zz",
        "/%ff",
    ] {
        let e = split_section_id(Some(bad)).unwrap_err();
        assert!(
            e.message().contains("platform path"),
            "{bad}: {}",
            e.message()
        );
    }
    assert!(is_platform_path("/a?b=../c"));
    assert!(is_platform_path("/a/..."));
    assert!(!is_platform_path("/a/..?x"));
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

// ── Conformance (spec/conformance/fixtures/remote) ──────────────────────────

#[test]
fn remote_conformance_fixtures() {
    let all = fixtures("remote");
    for (name, fx) in &all {
        if let Some(envelopes) = fx["envelopes"].as_array() {
            for e in envelopes {
                let sid = e["sectionId"].as_str().unwrap();
                match e["error"].as_str() {
                    Some(code) => {
                        let err = split_section_id(Some(sid)).unwrap_err();
                        assert_eq!(err.code(), code, "{name}: {sid:?}");
                    }
                    None => {
                        let got = split_section_id(Some(sid))
                            .unwrap_or_else(|err| panic!("{name}: {sid:?}: {err}"));
                        let mut want = json!({ "path": got.path });
                        if let Some(s) = got.section_id {
                            want["sectionId"] = Value::from(s);
                        }
                        assert_eq!(jcs(&want), jcs(&e["expect"]), "{name}: {sid:?}");
                    }
                }
            }
            continue;
        }
        let rw = Rewriter::new(
            fx["namespace"].as_str().unwrap(),
            fx["path"].as_str().unwrap(),
        );
        if fx["limits"].is_object() {
            check_limits(fx);
            continue;
        }
        if let Some(list) = fx["refused"].as_array() {
            for r in list {
                let ok = if let Some(n) = r.get("node") {
                    rw.node(n.clone()).is_ok()
                } else if let Some(o) = r.get("op") {
                    rw.op(o.clone()).is_ok()
                } else if let Some(d) = r.get("document") {
                    rw.document(d.clone()).is_ok()
                } else {
                    rw.action(r["action"].clone()).is_ok()
                };
                assert!(!ok, "{name}: {r} was accepted");
            }
            continue;
        }
        let got = if fx.get("document").is_some() {
            let d = rw.document(fx["document"].clone()).unwrap();
            json!({ "root": d.root, "state": d.state, "channels": d.channels })
        } else if let Some(list) = fx["ops"].as_array() {
            Value::Array(rw.ops(list.clone()).unwrap())
        } else {
            let actions = fx["actions"].as_array().unwrap().iter();
            actions.map(|a| rw.action(a.clone()).unwrap()).collect()
        };
        assert_eq!(
            jcs(&got),
            jcs(&fx["expect"]),
            "{name}: {}",
            fx["description"]
        );
    }
    if support::has_spec() {
        assert_eq!(all.len(), 8, "the remote fixtures");
    }
}

/// At each limit the output is taken; one past it, refused.
fn check_limits(fx: &Value) {
    let ns = fx["namespace"].as_str().unwrap();
    let path = fx["path"].as_str().unwrap();
    let max = |k: &str| fx["limits"][k].as_u64().unwrap() as usize;
    let doc = |d: Value| Rewriter::new(ns, path).document(d).map(|_| ());
    let batch = |ops: Vec<Value>| Rewriter::new(ns, path).batch(ops).map(|_| ());
    let nodes = |n: usize| vec![json!({ "type": "A" }); n];
    let chain = |n: usize| {
        (1..n).fold(
            json!({ "type": "A" }),
            |c, _| json!({ "type": "A", "fallback": c }),
        )
    };
    let empty = format!(r#"{{"root":null,"state":{{"{ns}/x":""}},"channels":[]}}"#).len();
    let names = |first: usize| -> Vec<String> {
        (0..max("channelBytes") / 256)
            .map(|i| format!("{i:c<w$}", w = if i == 0 { first } else { 249 }))
            .collect()
    };
    type Case<'a> = (&'a str, Box<dyn Fn(usize) -> viewdat::Result<()> + 'a>);
    let cases: Vec<Case<'_>> = vec![
        (
            "nodes",
            Box::new(|n| {
                doc(json!({ "root": { "type": "A", "children": nodes(max("nodes") - 1 + n) } }))
            }),
        ),
        (
            "nodes of a batch",
            Box::new(|n| {
                batch(vec![
                    json!({ "op": "insert", "parent": "l", "nodes": nodes(max("nodes") - 1 + n) }),
                    json!({ "op": "replace", "id": "x", "node": { "type": "A" } }),
                ])
            }),
        ),
        (
            "treeDepth",
            Box::new(|n| doc(json!({ "root": chain(max("treeDepth") + n) }))),
        ),
        (
            "bytes",
            Box::new(|n| {
                let x = "é".repeat(100) + &"x".repeat(max("bytes") - empty - 200 + n);
                doc(json!({ "root": null, "state": { "x": x } }))
            }),
        ),
        (
            "ops",
            Box::new(|n| batch(vec![json!({ "op": "remove", "id": "x" }); max("ops") + n])),
        ),
        (
            "channels",
            Box::new(|n| {
                let c: Vec<String> = (0..max("channels") + n).map(|i| format!("c{i}")).collect();
                doc(json!({ "root": null, "channels": c }))
            }),
        ),
        (
            "channels of a batch",
            Box::new(|n| {
                batch(
                    (0..max("channels") + n)
                        .map(|i| json!({ "op": "subscribe", "channel": format!("c{i}") }))
                        .collect(),
                )
            }),
        ),
        (
            "channelBytes",
            Box::new(|n| doc(json!({ "root": null, "channels": names(249 + n) }))),
        ),
    ];
    for (what, make) in &cases {
        make(0).unwrap_or_else(|e| panic!("{what}: {e}"));
        assert_eq!(make(1).expect_err(what).code(), "remote_failed", "{what}");
    }
    // One channel named twice counts once.
    let d = json!({ "root": null, "channels": vec!["c"; max("channels") + 1] });
    let d = Rewriter::new(ns, path).document(d).unwrap();
    assert_eq!(d.channels, [format!("{ns}/c")]);
    let size = max("pathBytes");
    let long = |n: usize| format!("/{}{}", "é".repeat(10), "a".repeat(size - 21 + n));
    assert!(is_platform_path(&long(0)));
    assert!(!is_platform_path(&long(1)));
    // The path goes into every action, so a small document can't become a huge one.
    let press = json!({ "type": "A", "on": { "press": { "do": "server", "event": "a" } } });
    let many = vec![press; 1 + max("bytes") / size];
    let e = Rewriter::new(ns, format!("/{}", "a".repeat(size - 1)))
        .document(json!({ "root": { "type": "A", "children": many } }))
        .unwrap_err();
    assert!(e.message().contains("bytes"), "{e}");
}
