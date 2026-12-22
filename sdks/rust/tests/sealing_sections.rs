#![cfg(feature = "schema")]
//! Behavior beyond the conformance fixtures: sealed args, the section manifest, and the windowing helper.

mod support;

use bytes::Bytes;
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use support::{HandleBytes, Lines, shop_catalog};
use viewdat::{
    App, AppHandle, ChannelParams, Ctx, Document, Encoder, Error, JsonSchema, Op, Route,
    SectionDef, SectionParams, StreamOptions, defer, feed_window, node, ops, sealed, section,
    server,
};

const SECRET: &str = "viewdat-test-secret-0123456789abcdef0123456789";

fn app() -> AppHandle {
    App::new(shop_catalog())
        .logger(Lines::default())
        .seal_keys([("k1", SECRET)])
        .view("/cart", |_ctx: Ctx| async {
            Document::new(
                node("Button").with_id("remove").with_on(
                    "press",
                    server("cart.remove")
                        .args(json!({ "sku": "A", "qty": 2 }))
                        .seal(),
                ),
            )
        })
        .build()
}

async fn get(app: &AppHandle, protocol: Option<&str>) -> (u16, Value, String) {
    let mut r = http::Request::get("/cart").header("Accept", "application/vnd.viewdat+json");
    if let Some(p) = protocol {
        r = r.header("Viewdat-Protocol", p);
    }
    let res = app.handle_bytes(r.body(Bytes::new()).unwrap()).await;
    let version = res.headers()["viewdat-protocol"]
        .to_str()
        .unwrap()
        .to_owned();
    (
        res.status().as_u16(),
        serde_json::from_slice(res.body()).unwrap_or(Value::Null),
        version,
    )
}

#[tokio::test]
async fn every_client_gets_a_seal_and_the_protocol_is_1_0() {
    let app = app();
    for protocol in [Some("1.0"), Some("1.1"), None] {
        let (status, body, version) = get(&app, protocol).await;
        assert_eq!(
            (status, version.as_str(), body["viewdat"].as_str()),
            (200, "1.0", Some("1.0"))
        );
        let press = &body["root"]["on"]["press"];
        assert_eq!(press["event"], "cart.remove");
        assert!(press.get("args").is_none(), "{protocol:?}");
        let sealed = press["sealed"].as_str().unwrap();
        assert!(sealed.starts_with("k1.") && sealed.split('.').count() == 3);
        assert!(press.get("seal").is_none(), "`seal` never reaches the wire");
    }
    // An unknown major is refused, as for any other response.
    assert_eq!(get(&app, Some("2.0")).await.0, 426);
}

#[tokio::test]
async fn sealing_without_keys_or_with_a_path_that_doesnt_decode_is_a_500_for_every_client() {
    let unsealed = App::new(shop_catalog())
        .logger(Lines::default())
        .view("/cart", |_ctx: Ctx| async {
            Document::new(
                node("Button")
                    .with_id("b")
                    .with_on("press", server("cart.remove").seal()),
            )
        })
        .build();
    assert_eq!(get(&unsealed, Some("1.0")).await.0, 500);
    let bad = App::new(shop_catalog())
        .logger(Lines::default())
        .seal_keys([("k1", SECRET)])
        .view("/bad", |_ctx: Ctx| async {
            Document::new(
                node("Button")
                    .with_id("b")
                    .with_on("press", server("x.y").seal()),
            )
            .with_path("/caf%E9")
        })
        .build();
    let res = bad
        .handle_bytes(
            http::Request::get("/bad")
                .header("Viewdat-Protocol", "1.0")
                .body(Bytes::new())
                .unwrap(),
        )
        .await;
    assert_eq!(res.status(), 500);
    // The standalone encoder has no view to bind a seal to.
    let doc = Document::new(
        node("Button")
            .with_id("b")
            .with_on("press", server("x.y").seal()),
    );
    assert_eq!(Encoder::new().document(&doc).unwrap_err().status(), 500);
}

#[test]
#[should_panic(expected = "seal key 1: its secret must be at least 32 bytes")]
fn a_short_secret_is_a_startup_error() {
    let _ = App::new(shop_catalog())
        .seal_keys([("k1", "short")])
        .build();
}

#[test]
fn a_secret_is_counted_in_bytes() {
    let _ = App::new(shop_catalog())
        .seal_keys([("k1", "é".repeat(16))])
        .build(); // 32 bytes, 16 characters
}

#[test]
#[should_panic(expected = "at least 32 bytes")]
fn a_secret_of_15_two_byte_characters_is_too_short() {
    let _ = App::new(shop_catalog())
        .seal_keys([("k1", "é".repeat(15))])
        .build();
}

/// With a `kid` and a secret the wrong way round, the `kid` is the secret.
#[test]
fn an_error_about_a_key_has_no_part_of_it() {
    let secret = "0123456789abcdef0123456789abcdef";
    let start = || App::new(shop_catalog()).seal_keys([("k1", SECRET), (secret, "k2")]);
    let said = std::panic::catch_unwind(start).err().unwrap();
    assert_eq!(
        *said.downcast::<String>().unwrap(),
        "viewdat: seal key 2: its secret must be at least 32 bytes (UTF-8)"
    );
}

#[test]
#[should_panic(expected = "seal key 2: its kid \"k1\" is used twice")]
fn a_duplicate_kid_is_a_startup_error() {
    let _ = App::new(shop_catalog())
        .seal_keys([("k1", SECRET), ("k1", SECRET)])
        .build();
}

#[test]
#[should_panic(expected = "no seal keys")]
fn a_sealed_handler_without_keys_is_a_startup_error() {
    let _ = App::new(shop_catalog())
        .view(
            "/x",
            Route::new(|_c: Ctx| async { None::<Document> })
                .event("x.y", sealed(|_ctx: Ctx| async { Vec::<Op>::new() })),
        )
        .build();
}

#[tokio::test]
async fn a_published_batch_cant_carry_a_sealed_action() {
    let app = app();
    let err = app
        .publish(
            "c",
            ops![ops::replace(
                node("Button")
                    .with_id("b")
                    .with_on("press", server("x.y").seal())
            )],
        )
        .await
        .unwrap_err();
    assert_eq!(err.status(), 500, "{err}");
    // Inside a section it is that section's `render_failed`: its fallback is used, else it is removed.
    let lines = Lines::default();
    let app = App::new(shop_catalog())
        .logger(lines.clone())
        .seal_keys([("k1", SECRET)])
        .auth(|_ctx: Ctx| async { Ok("u1".to_owned()) })
        .section(
            "buy",
            SectionDef::new(|_ctx: Ctx| async {
                Ok::<_, Error>(
                    node("Button")
                        .with_id("b")
                        .with_on("press", server("x.y").seal()),
                )
            }),
        )
        .stream(StreamOptions::new())
        .channel("*", |_c: Ctx, _p: ChannelParams| async { true })
        .build();
    let res = app
        .handle(
            http::Request::get("/_viewdat/stream?channels=c")
                .body(Bytes::new())
                .unwrap(),
        )
        .await;
    let mut body = res.into_body().boxed();
    let mut read = async || {
        let chunk = tokio::time::timeout(Duration::from_secs(5), body.next())
            .await
            .unwrap()
            .unwrap();
        String::from_utf8(chunk.to_vec()).unwrap()
    };
    read().await; // hello
    read().await; // baseline
    let fallback = node("Text").with_prop("text", "unavailable");
    app.publish(
        "c",
        ops![ops::insert(
            "list",
            [
                section("buy", ()).with_fallback(fallback),
                section("buy", ())
            ]
        )],
    )
    .await
    .unwrap();
    let msg = read().await;
    let m: Value = serde_json::from_str(msg.trim().strip_prefix("data: ").unwrap()).unwrap();
    assert_eq!(
        m["ops"][0]["nodes"],
        json!([{ "type": "Text", "props": { "text": "unavailable" } }]),
        "the fallback is used, and the section without one is removed"
    );
    assert!(
        lines.joined().contains("render_failed"),
        "{}",
        lines.joined()
    );
}

#[tokio::test]
async fn a_references_fallback_cant_be_sealed_in_a_batch_even_if_it_isnt_shown() {
    let buy = || {
        node("Button")
            .with_id("b")
            .with_on("press", server("x.y").seal())
    };
    let ok = |text: &str| Ok::<_, Error>(node("Text").with_prop("text", text));
    let lines = Lines::default();
    let app = App::new(shop_catalog())
        .logger(lines.clone())
        .seal_keys([("k1", SECRET)])
        .section(
            "hello",
            SectionDef::new(move |_ctx: Ctx| async move { ok("hello") }),
        )
        .section(
            "nested",
            SectionDef::new(move |_ctx: Ctx| async move {
                Ok::<_, Error>(node("Stack").with_child(section("hello", ()).with_fallback(buy())))
            }),
        )
        .section(
            "alias",
            SectionDef::new(move |_ctx: Ctx| async move {
                Ok::<_, Error>(section("hello", ()).with_fallback(buy()))
            }),
        )
        .channel("*", |_c: Ctx, _p: ChannelParams| async { true })
        .build();
    // Outside any section, the `publish` fails.
    let err = app
        .publish(
            "c",
            ops![ops::replace_with(
                "x",
                section("hello", ()).with_fallback(buy())
            )],
        )
        .await
        .unwrap_err();
    assert!(err.message().contains("can't be published"), "{err}");
    // Inside one, that section fails.
    let s = app.test().stream().channels(["c"]).await.unwrap();
    s.next().await;
    let unavailable = || node("Text").with_prop("text", "unavailable");
    app.publish(
        "c",
        ops![ops::insert(
            "list",
            ["nested", "alias"].map(|name| section(name, ()).with_fallback(unavailable()))
        )],
    )
    .await
    .unwrap();
    let shown = json!({ "type": "Text", "props": { "text": "unavailable" } });
    assert_eq!(s.next().await["ops"][0]["nodes"], json!([shown, shown]));
    assert!(
        lines.joined().contains("renders a sealed action"),
        "{}",
        lines.joined()
    );
}

#[tokio::test]
async fn a_deferred_part_cant_be_sealed_in_a_batch() {
    let buy = || {
        node("Button")
            .with_id("b")
            .with_on("press", server("x.y").seal())
    };
    let text = |text: &str| node("Text").with_prop("text", text);
    let late = move || defer("late", text("..."), async move { Ok(buy()) });
    let lines = Lines::default();
    let app = App::new(shop_catalog())
        .logger(lines.clone())
        .seal_keys([("k1", SECRET)])
        .section(
            "plain",
            SectionDef::new(move |_ctx: Ctx| async move {
                Ok::<_, Error>(node("Stack").with_child(late().with_fallback(text("later"))))
            }),
        )
        .section(
            "bare",
            SectionDef::new(move |_ctx: Ctx| async move {
                Ok::<_, Error>(node("Stack").with_child(late()))
            }),
        )
        .section(
            "sealed",
            SectionDef::new(move |_ctx: Ctx| async move {
                Ok::<_, Error>(node("Stack").with_child(late().with_fallback(buy())))
            }),
        )
        .channel("*", |_c: Ctx, _p: ChannelParams| async { true })
        .build();
    let s = app.test().stream().channels(["c"]).await.unwrap();
    s.next().await;
    for (name, shown) in [
        (
            "plain",
            json!([{ "type": "Stack", "children": [
                { "type": "Text", "id": "late", "props": { "text": "later" } }
            ] }]),
        ),
        ("bare", json!([{ "type": "Stack" }])),
        // As when the section itself renders one.
        (
            "sealed",
            json!([{ "type": "Text", "props": { "text": "unavailable" } }]),
        ),
    ] {
        let nodes = [section(name, ()).with_fallback(text("unavailable"))];
        app.publish("c", ops![ops::insert("list", nodes)])
            .await
            .unwrap();
        assert_eq!(s.next().await["ops"][0]["nodes"], shown, "{name}");
    }
    let log = lines.joined();
    assert!(
        log.contains("defer \"late\" renders a sealed action"),
        "{log}"
    );
}

#[derive(Deserialize, JsonSchema)]
#[allow(dead_code)]
struct Rec {
    #[schemars(range(min = 1, max = 24))]
    limit: u32,
}

#[test]
fn the_manifest_is_compact_json_with_sorted_keys() {
    let app = App::new(shop_catalog())
        .section(
            "recs",
            SectionDef::new(|_ctx: Ctx, _p: SectionParams<Rec>| async {
                Ok::<_, Error>(node("Text"))
            })
            .meta(json!({ "label": "Recommended", "category": "Commerce" })),
        )
        .section(
            "plain",
            SectionDef::new(|_ctx: Ctx| async { Ok::<_, Error>(node("Text")) }),
        )
        .build();
    let text = app.sections_manifest();
    let v: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(text, viewdat::__private::jcs(&v), "compact, keys sorted");
    assert_eq!(
        v["sections"]["plain"],
        json!({ "params": { "type": "object" } })
    );
    assert_eq!(
        v["sections"]["recs"]["meta"],
        json!({ "category": "Commerce", "label": "Recommended" })
    );
    let p = &v["sections"]["recs"]["params"];
    assert_eq!(
        (p["type"].clone(), p["required"].clone()),
        (json!("object"), json!(["limit"]))
    );
    assert_eq!(
        (
            p["properties"]["limit"]["minimum"].clone(),
            p["properties"]["limit"]["maximum"].clone()
        ),
        (json!(1), json!(24))
    );
}

#[test]
fn feed_window_is_the_hand_written_ops_of_a_page_load() {
    let page = |n: i64| node("Stack").with_id(format!("page-{n}"));
    let hole = |n: i64| node("PagePlaceholder").with_id(format!("page-{n}"));
    let more = |n: i64| server("feed.more").arg("page", n);
    let by_hand = |n: i64| -> Vec<Op> {
        let mut out = ops![ops::insert("feed", [page(n)])];
        if n - 5 >= 0 {
            out.push(ops::replace(hole(n - 5)).if_exists().into());
        }
        out.push(ops::update("feed").on("endReached", more(n + 1)).into());
        out
    };
    for n in [1, 4, 5, 6, 40] {
        let w: Vec<Op> = feed_window("feed", n, page(n), 5, hole)
            .next(Some(more(n + 1)))
            .into();
        assert_eq!(w, by_hand(n), "page {n}");
    }
    // The last page removes the handler.
    let last = feed_window("feed", 6, page(6), 5, hole)
        .next(None::<viewdat::ServerAction>)
        .ops();
    assert_eq!(last[2], ops::update("feed").remove_on("endReached").into());
}

#[tokio::test]
async fn a_sealed_action_inside_a_deferred_part_is_sealed_with_the_documents_path() {
    let view = |ctx_defer: bool| {
        move |_ctx: Ctx| async move {
            let button = || {
                node("Button")
                    .with_id("b")
                    .with_on("press", server("x.y").seal())
            };
            let root = if ctx_defer {
                node("Stack").with_id("root").with_child(viewdat::defer(
                    "late",
                    node("Text").with_id("late"),
                    async move { Ok(button().with_id("late")) },
                ))
            } else {
                node("Stack")
                    .with_id("root")
                    .with_child(button().with_id("late"))
            };
            Document::new(root).with_path("/canonical")
        }
    };
    let app = App::new(shop_catalog())
        .seal_keys([("k1", SECRET)])
        .view("/progressive", view(true))
        .view("/plain", view(false))
        .build();
    let get = |path: &str, accept: &str| {
        http::Request::get(path)
            .header("Accept", accept)
            .header("Viewdat-Protocol", "1.1")
            .body(Bytes::new())
            .unwrap()
    };
    let plain = app
        .handle_bytes(get("/plain", "application/vnd.viewdat+json"))
        .await;
    let plain: Value = serde_json::from_slice(plain.body()).unwrap();
    let want = plain["root"]["children"][0]["on"]["press"]["sealed"]
        .as_str()
        .expect("a seal")
        .to_owned();
    let res = app
        .handle_bytes(get("/progressive", "application/vnd.viewdat+ndjson"))
        .await;
    let text = String::from_utf8(res.body().to_vec()).unwrap();
    let lines: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 2, "the part line arrives: {text}");
    assert_eq!(lines[1]["ops"][0]["node"]["on"]["press"]["sealed"], want);
}

#[tokio::test]
async fn a_client_that_accepts_ndjson_gets_the_same_seals() {
    let button = |id: &str| {
        node("Button")
            .with_id(id)
            .with_on("press", server("x.y").seal())
    };
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .seal_keys([("k1", SECRET)])
        .view("/", move |ctx: Ctx| async move {
            let mut root = node("Stack").with_child(button("now"));
            if ctx.query("defer").is_some() {
                let late = async move { Ok(button("late")) };
                root = root.with_child(viewdat::defer("late", node("Text"), late));
            }
            Document::new(root)
        })
        .build();
    let load = async |url: &str, accept: &str| {
        let req = http::Request::get(url).header("Accept", accept);
        let res = app.handle_bytes(req.body(Bytes::new()).unwrap()).await;
        assert_eq!(res.status(), 200, "{url} {accept}");
        let text = String::from_utf8(res.body().to_vec()).unwrap();
        serde_json::from_str::<Value>(text.lines().next().unwrap()).unwrap()
    };
    let json = "application/vnd.viewdat+json";
    let ndjson = "application/vnd.viewdat+ndjson, application/vnd.viewdat+json";
    let plain = load("/", json).await;
    assert!(plain["root"]["children"][0]["on"]["press"]["sealed"].is_string());
    assert_eq!(load("/", ndjson).await, plain);
    let first = load("/?defer=1", ndjson).await;
    assert_eq!(first["deferred"], json!(["late"]));
    assert!(first["root"]["children"][0]["on"]["press"]["sealed"].is_string());
}
