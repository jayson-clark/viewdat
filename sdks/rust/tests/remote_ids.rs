#![cfg(feature = "remote")]
//! Remote sections: the remote ids one response shows, and what its sections come to together (sections §8.2).

mod support;

use bytes::Bytes;
use serde::Deserialize;
use serde_json::{Value, json};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use support::remote::{always, get, post, remote_views, shop_catalog};
use support::{HandleBytes, Lines, json_of};
use viewdat::{
    App, AppHandle, Ctx, Document, Error, Mode, Remote, Route, SectionDef, node, ops, section,
};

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
                Ok::<_, Error>(node("Page").with_id("w").with_child(inner))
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
                Ok::<_, Error>(vec![ops::replace_with("acme/list", shown)])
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
    ctx.section(name, json!({ "path": "/list" })).await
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
