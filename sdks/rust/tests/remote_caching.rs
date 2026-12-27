#![cfg(feature = "remote")]
//! Remote sections: what a response with one varies on and how long it may be kept (sections §8.1).

mod support;

use bytes::Bytes;
use serde_json::json;
use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use support::remote::{
    always, get, get_home, host, host_answered, host_varying, host_with, platform, remote_views,
};
use support::{HandleBytes, header, json_of};
use viewdat::{Ctx, Dimension, Document, Error, Mode, Remote, Route, node, ops, section};

#[tokio::test]
async fn is_no_more_shareable_than_the_platforms_answer() {
    let no_store = host(&platform(Some("no-store"), false))
        .handle_bytes(get_home("shop@5"))
        .await;
    assert_eq!(header(&no_store, "cache-control"), Some("no-store"));
    let revalidated = host(&platform(None, false))
        .handle_bytes(get_home("shop@5"))
        .await;
    assert_eq!(header(&revalidated, "cache-control"), Some("no-cache"));
}

#[tokio::test]
async fn reading_the_visitors_context_for_the_platform_is_not_an_undeclared_read() {
    let res = host_varying(&platform(None, false), Mode::Development)
        .handle_bytes(get_home("shop@5"))
        .await;
    assert_eq!(res.status(), 200, "{}", String::from_utf8_lossy(res.body()));
    assert!(
        header(&res, "vary")
            .unwrap()
            .to_ascii_lowercase()
            .contains("viewdat-locale")
    );
}

#[tokio::test]
async fn a_304_before_the_render_doesnt_repeat_the_views_own_caching() {
    let app = host_with(&platform(Some("private, max-age=5"), false), |app| {
        app.view(
            "/versioned",
            Route::new(|_ctx: Ctx| async {
                Document::new(section("menu", json!({ "store": "5" })))
            })
            .varies([Dimension::Catalog])
            .cache("public, max-age=600")
            .version(|_ctx: Ctx| async { 1u32 }),
        )
    });
    let first = app.handle_bytes(get("/versioned", "shop@5")).await;
    assert_eq!(header(&first, "cache-control"), Some("private, max-age=5"));
    let mut again = get("/versioned", "shop@5");
    let etag = first.headers()["etag"].clone();
    again.headers_mut().insert("if-none-match", etag);
    let again = app.handle_bytes(again).await;
    assert_eq!(again.status(), 304);
    assert_eq!(header(&again, "cache-control"), None);
    assert_eq!(
        header(&again, "vary"),
        Some(
            "Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale, Viewdat-Timezone, Viewdat-Platform, Viewdat-Catalog"
        )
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
    assert_eq!(header(&res, "cache-control"), Some("max-age=300"));
    assert_eq!(
        json_of(&res)["root"]["children"][0],
        json!({ "type": "Page", "id": "menu" })
    );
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
        assert_eq!(
            header(&res, "cache-control").unwrap().contains("no-store"),
            expected
        );
    }
}

#[tokio::test]
async fn varies_on_the_catalog_without_the_platforms_part() {
    let h = remote_views(always(json!({ "root": { "type": "MenuList" } })), |a| a);
    let res = h.handle_bytes(get("/one", "shop@1")).await;
    assert!(
        header(&res, "vary")
            .unwrap()
            .to_ascii_lowercase()
            .contains("viewdat-catalog")
    );
    assert!(
        header(&res, "cache-control")
            .unwrap()
            .contains("max-age=60")
    );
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
    assert_eq!(header(&res, "cache-control"), Some("no-store"));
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
    assert_eq!(header(&res, "cache-control"), Some("no-store"));
    let vary = header(&res, "vary").unwrap().to_ascii_lowercase();
    assert!(vary.contains("viewdat-locale"), "{vary}");
}

/// A platform whose every answer is private, and has a number of its own.
fn numbered() -> Remote {
    let n = Arc::new(std::sync::atomic::AtomicU32::new(0));
    Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
        move |_req: http::Request<Bytes>| {
            let who = n.fetch_add(1, Ordering::SeqCst);
            let doc = json!({ "root": { "type": "MenuItem" }, "state": { "who": who } });
            let mut res = http::Response::new(Bytes::from(doc.to_string()));
            res.headers_mut()
                .insert("cache-control", http::HeaderValue::from_static("private"));
            async move { Ok::<_, Infallible>(res) }
        },
    )
}

#[tokio::test]
async fn an_auth_hook_may_answer_nobody_and_each_guest_is_rendered_apart() {
    let h = remote_views(numbered(), |a| {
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

#[tokio::test]
async fn a_private_answer_in_a_channel_batch_is_rendered_for_each_guest() {
    let h = remote_views(numbered(), |a| a);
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
