#![cfg(feature = "remote")]
//! Remote sections (sections §8): a platform's view shown as a section of the host, and what is shown when there is
//! none or the host refuses it.

mod support;

use bytes::Bytes;
use serde_json::{Value, json};
use std::convert::Infallible;
use support::remote::{
    get, get_home, host, host_answered, host_varying, platform, post, remote_views, shop_catalog,
    shown,
};
use support::{HandleBytes, Lines, header, json_of};
use viewdat::{App, Ctx, Document, Mode, Remote, Route, SectionDef, node, section};

#[tokio::test]
async fn shows_a_platform_view_as_a_section_in_the_remotes_namespace() {
    let p = platform(Some("max-age=60"), false);
    let res = host(&p).handle_bytes(get_home("shop@5")).await;
    assert_eq!(res.status(), 200);
    assert_eq!(header(&res, "cache-control"), Some("max-age=60"));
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
async fn refuses_an_answer_over_4_mib() {
    let doc = r#"{"root":{"type":"MenuItem","id":"i1"}}"#;
    for (padding, id) in [(0, "acme/i1"), (1, "fb5")] {
        let spaces = " ".repeat((4 << 20) - doc.len() + padding);
        let body = Bytes::from(format!("{doc}{spaces}"));
        let platform = Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
            move |_req: http::Request<Bytes>| {
                let res = http::Response::new(body.clone());
                async move { Ok::<_, Infallible>(res) }
            },
        );
        let host = remote_views(platform, |app| app);
        assert_eq!(shown(&host, "/one").await["id"], id);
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
        assert_ne!(header(&res, "cache-control"), Some("no-store"));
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
