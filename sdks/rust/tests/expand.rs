//! Expand conformance (spec/conformance/fixtures/expand) and section expansion behavior.

mod support;

use serde::Deserialize;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use support::shop::*;
use support::{Lines, shop_catalog};
use viewdat::__private::jcs;
use viewdat::{App, Ctx, Document, Error, Mode, Node, SectionDef, json, ops, section, server};

#[tokio::test]
async fn every_expand_fixture_matches() {
    if !support::has_spec() {
        return;
    }
    let fixtures = support::fixtures("expand");
    assert!(fixtures.len() >= 8);
    for (name, fx) in fixtures {
        let mode = if fx.get("mode").and_then(|m| m.as_str()) == Some("development") {
            Mode::Development
        } else {
            Mode::Production
        };
        let mut app = App::new(shop_catalog()).mode(mode).logger(Lines::default());
        for (sname, s) in fx["sections"].as_object().unwrap() {
            // `"output": null` is a section with nothing to show.
            let output = s
                .get("output")
                .map(|o| (!o.is_null()).then(|| Node::from_json(o).unwrap()));
            let error = s.get("error").and_then(|e| e.as_str()).map(str::to_owned);
            app = app.section(
                sname,
                SectionDef::new(move |_ctx: Ctx| {
                    let (output, error) = (output.clone(), error.clone());
                    async move {
                        match (output, error) {
                            (_, Some(e)) => {
                                Err(Error::new("stub").with_message(format!("stub {e}")))
                            }
                            (Some(o), None) => Ok(o),
                            (None, None) => unreachable!(),
                        }
                    }
                }),
            );
        }
        let source = Document::from_json(&fx["source"]).unwrap();
        let result = app.build().expand(source).await;
        match fx["expect"].get("error").and_then(|e| e.as_str()) {
            Some(code) => assert_eq!(
                result.err().map(|e| e.code().to_owned()).as_deref(),
                Some(code),
                "{name}"
            ),
            None => {
                let doc = result.unwrap_or_else(|e| panic!("{name}: {e}"));
                assert_eq!(
                    jcs(&serde_json::to_value(&doc).unwrap()),
                    jcs(&fx["expect"]["document"]),
                    "{name}: {}",
                    fx["description"]
                );
            }
        }
    }
}

fn dev_app() -> (App, Lines) {
    let lines = Lines::default();
    (
        App::new(shop_catalog())
            .mode(Mode::Development)
            .logger(lines.clone()),
        lines,
    )
}

#[tokio::test]
async fn expands_siblings_concurrently_and_keeps_their_order() {
    #[derive(Deserialize)]
    struct P {
        n: u32,
    }
    let started = Arc::new(AtomicUsize::new(0));
    let s = started.clone();
    let (app, _) = dev_app();
    let app = app
        .section(
            "slow",
            SectionDef::new(move |_ctx: Ctx, p: P| {
                let s = s.clone();
                async move {
                    s.fetch_add(1, Ordering::SeqCst);
                    // Both must have started before either finishes.
                    while s.load(Ordering::SeqCst) < 2 {
                        tokio::task::yield_now().await;
                    }
                    Ok::<_, Error>(Text::new(format!("slow{}", p.n)))
                }
            }),
        )
        .build();
    let doc = Document::new(Stack::new().children([
        Node::from(section("slow", json!({ "n": 1 }))),
        section("slow", json!({ "n": 2 })).into(),
        Text::new("static").into(),
    ]));
    let out = tokio::time::timeout(std::time::Duration::from_secs(2), app.expand(doc))
        .await
        .expect("ran concurrently")
        .unwrap();
    let v = serde_json::to_value(&out).unwrap();
    let texts: Vec<_> = v["root"]["children"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["props"]["text"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(texts, ["slow1", "slow2", "static"]);
}

#[tokio::test]
async fn validates_params_applies_defaults_and_reports_invalid_params() {
    #[derive(Deserialize)]
    struct P {
        #[serde(default = "eight")]
        limit: i64,
    }
    fn eight() -> i64 {
        8
    }
    let (app, _) = dev_app();
    let app = app
        .section(
            "recs",
            SectionDef::new(|_ctx: Ctx, p: P| async move {
                Ok::<_, Error>(Text::new(format!("limit {}", p.limit)))
            }),
        )
        .build();
    let ok = app
        .expand(Document::new(Stack::new().child(section("recs", ()))))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&ok).unwrap()["root"]["children"][0]["props"]["text"],
        "limit 8"
    );
    let bad = app
        .expand(Document::new(
            Stack::new().child(section("recs", json!({ "limit": "x" }))),
        ))
        .await;
    let e = bad.unwrap_err();
    assert_eq!(e.code(), "invalid_params");
    assert!(e.message().contains("limit"), "{}", e.message());
}

/// `2.0` and `2` are the same JSON number (protocol §1): an integer param takes either.
#[tokio::test]
async fn an_integer_param_takes_a_number_written_with_a_fraction() {
    #[derive(Deserialize)]
    #[cfg_attr(feature = "schema", derive(viewdat::JsonSchema))]
    struct P {
        limit: u32,
    }
    let (app, _) = dev_app();
    let app = app.section(
        "plain",
        SectionDef::new(|_ctx: Ctx, p: P| async move {
            Ok::<_, Error>(Text::new(format!("plain {}", p.limit)))
        }),
    );
    #[cfg(feature = "schema")]
    let app = app.section(
        "typed",
        SectionDef::new(
            |_ctx: Ctx, viewdat::SectionParams(p): viewdat::SectionParams<P>| async move {
                Ok::<_, Error>(Text::new(format!("typed {}", p.limit)))
            },
        ),
    );
    let app = app.build();
    let sections: &[&str] = if cfg!(feature = "schema") {
        &["plain", "typed"]
    } else {
        &["plain"]
    };
    for name in sections {
        let show = |params| app.expand(Document::new(section(*name, params)));
        let out = show(json!({ "limit": 2.0 })).await.unwrap();
        assert_eq!(
            serde_json::to_value(&out).unwrap()["root"]["props"]["text"],
            format!("{name} 2")
        );
        let e = show(json!({ "limit": 2.5 })).await.unwrap_err();
        assert_eq!(e.code(), "invalid_params", "{e}");
    }
}

#[tokio::test]
async fn warns_in_development_when_the_output_id_wins() {
    let (app, lines) = dev_app();
    let app = app
        .section(
            "badge",
            SectionDef::new(|_ctx: Ctx| async { Ok::<_, Error>(Text::new("x").id("inner")) }),
        )
        .build();
    let _ = app
        .expand(Document::new(
            Stack::new().child(section("badge", ()).with_id("outer")),
        ))
        .await
        .unwrap();
    let log = lines.joined();
    assert!(
        log.contains("\"inner\" wins") && log.contains("\"outer\" was ignored"),
        "{log}"
    );
}

#[tokio::test]
async fn gives_sections_section_id_and_ctx_section_and_stamps_nested_ids() {
    #[derive(Deserialize)]
    struct Row {
        sku: String,
    }
    let (app, _) = dev_app();
    let app = app
        .section(
            "row",
            SectionDef::new(|ctx: Ctx, Row { sku }: Row| async move {
                Ok::<_, Error>(
                    Button::new("Dismiss")
                        .id(format!("{}-{sku}", ctx.section_id().unwrap_or("")))
                        .on_press(server("recs.dismiss").args(json!({ "sku": sku }))),
                )
            }),
        )
        .section(
            "recs",
            SectionDef::new(|ctx: Ctx| async move {
                Ok::<_, Error>(Stack::new().child(ctx.section("row", json!({ "sku": "A" })).await?))
            }),
        )
        .build();
    let doc = app
        .expand(Document::new(
            Stack::new()
                .id("root")
                .child(section("recs", ()).with_id("home-recs")),
        ))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&doc).unwrap()["root"]["children"][0],
        json!({
            "type": "Stack",
            "id": "home-recs",
            "$src": { "section": "recs", "ref": "home-recs", "path": "root.children.0" },
            "children": [{
                "type": "Button", "id": "home-recs-A", "props": { "label": "Dismiss" },
                "on": { "press": { "do": "server", "event": "recs.dismiss", "args": { "sku": "A" }, "sectionId": "home-recs" } }
            }]
        })
    );
}

#[tokio::test]
async fn returns_the_source_unchanged_without_references() {
    let (app, _) = dev_app();
    let app = app.build();
    let doc = Document::new(Stack::new().children([Text::new("a"), Text::new("b")]));
    assert_eq!(app.expand(doc.clone()).await.unwrap(), doc);
}

#[tokio::test]
async fn expands_event_ops_and_drops_ops_whose_node_failed_in_production() {
    let lines = Lines::default();
    let app = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(lines.clone())
        .section(
            "total",
            SectionDef::new(|_ctx: Ctx| async { Ok::<_, Error>(Text::new("$8")) }),
        )
        .view(
            "/cart",
            support::blank().event("cart.x", |_ctx: Ctx| async {
                viewdat::ops![
                    ops::replace(section("total", ()).with_id("total")),
                    ops::replace(section("missing", ()).with_id("gone")),
                    ops::insert("list", [section("missing", ()), section("total", ())]),
                    ops::insert("list", [section("missing", ())]),
                    ops::root(section("total", ())),
                    ops::root(section("missing", ())),
                    ops::empty_root(),
                ]
            }),
        )
        .build();
    let out = app.test().event("/cart", "cart.x").await.unwrap();
    assert_eq!(
        out,
        vec![
            json!({ "op": "replace", "id": "total", "node": { "type": "Text", "id": "total", "props": { "text": "$8" } } }),
            json!({ "op": "insert", "parent": "list", "nodes": [{ "type": "Text", "props": { "text": "$8" } }] }),
            json!({ "op": "root", "node": { "type": "Text", "props": { "text": "$8" } } }),
            json!({ "op": "root", "node": null }),
        ]
    );
    assert_eq!(
        lines
            .all()
            .iter()
            .filter(|l| l.contains("unknown_section"))
            .count(),
        4
    );
}

#[tokio::test]
async fn ctx_section_fails_when_the_output_root_was_removed_in_production() {
    let build = |mode| {
        App::new(shop_catalog())
            .mode(mode)
            .logger(Lines::default())
            .section(
                "broken",
                SectionDef::new(|_ctx: Ctx| async { Err::<Text, _>(Error::new("boom")) }),
            )
            // Its output root is a reference that fails (and, in production, is removed).
            .section(
                "outer",
                SectionDef::new(|_ctx: Ctx| async { Ok::<_, Error>(section("broken", ())) }),
            )
            .section(
                "page",
                SectionDef::new(|ctx: Ctx| async move {
                    let failed = ctx.section("outer", ()).await.unwrap_err();
                    let shown = ctx.section("outer", ()).with_fallback(Text::new("fb"));
                    let shown = serde_json::to_value(shown.await?).unwrap();
                    let text = format!("{}; {}", failed.message(), shown["props"]["text"]);
                    Ok::<_, Error>(Text::new(text))
                }),
            )
            .build()
    };
    let doc = build(Mode::Production)
        .expand(Document::new(
            Stack::new().id("r").child(section("page", ()).with_id("p")),
        ))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&doc).unwrap()["root"]["children"][0]["props"]["text"],
        "section \"outer\" rendered a section that failed and has no fallback; \"fb\""
    );
}

#[tokio::test]
async fn ctx_section_fails_for_a_section_whose_output_shows_nothing() {
    let app = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .section(
            "empty",
            SectionDef::new(|_ctx: Ctx| async { Ok::<Option<Text>, Error>(None) }),
        )
        // Its output is a reference to a section with nothing to show.
        .section(
            "outer",
            SectionDef::new(|_ctx: Ctx| async { Ok::<_, Error>(section("empty", ())) }),
        )
        .section(
            "page",
            SectionDef::new(|ctx: Ctx| async move {
                let text = match ctx.section("outer", ()).await {
                    Ok(_) => "shown".to_owned(),
                    Err(e) => e.message().to_owned(),
                };
                Ok::<_, Error>(Text::new(text))
            }),
        )
        .build();
    let doc = app
        .expand(Document::new(
            Stack::new().id("r").child(section("page", ()).with_id("p")),
        ))
        .await
        .unwrap();
    let text = serde_json::to_value(&doc).unwrap()["root"]["children"][0]["props"]["text"].clone();
    assert!(text.as_str().unwrap().contains("nothing to show"), "{text}");
}

#[tokio::test]
async fn stamps_and_seals_server_actions_inside_optimistic_ops() {
    let (app, _) = dev_app();
    let app = app
        .section(
            "row",
            SectionDef::new(|_ctx: Ctx| async {
                Ok::<_, Error>(Button::new("Add").id("add").on_press(
                    server("cart.add").optimistic([ops::insert(
                        "list",
                        [Button::new("Undo").on_press(server("cart.undo"))],
                    )]),
                ))
            }),
        )
        .build();
    let doc = app
        .expand(Document::new(
            Stack::new().child(section("row", ()).with_id("r")),
        ))
        .await
        .unwrap();
    let v = serde_json::to_value(&doc).unwrap();
    let press = &v["root"]["children"][0]["on"]["press"];
    assert_eq!(press["sectionId"], "r");
    assert_eq!(
        press["optimistic"][0]["nodes"][0]["on"]["press"]["sectionId"],
        "r"
    );
}

#[test]
fn optimistic_ops_reject_section_references_and_disallowed_kinds() {
    use viewdat::{Encoder, Mode};
    let enc = |mode| Encoder::new().mode(mode);
    for mode in [Mode::Production, Mode::Development] {
        let a = server("x").optimistic([ops::replace(section("s", ()).with_id("a"))]);
        let err = enc(mode).action(&a.into()).unwrap_err();
        assert!(err.to_string().contains("section reference"), "{err}");
    }
    for op in viewdat::ops![
        ops::meta(json!({ "title": "t" })),
        viewdat::set_state(json!({ "a": 1 })),
        viewdat::back(),
    ] {
        let a = server("x").optimistic([op]);
        let err = enc(Mode::Production).action(&a.into()).unwrap_err();
        assert_eq!(err.status(), 500);
        assert!(err.to_string().contains("optimistic can't hold"), "{err}");
    }
}

#[test]
fn optimistic_round_trips_through_parse_and_is_omitted_when_empty() {
    let a: viewdat::Action = server("x")
        .optimistic(viewdat::ops![
            ops::remove("a").animate(true),
            ops::set_state(json!({ "k": 1 }))
        ])
        .into();
    let text = viewdat::Encoder::new().action(&a).unwrap().unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&text).unwrap()["optimistic"][1]["op"],
        "setState"
    );
    let back = viewdat::Action::from_json(&serde_json::from_str(&text).unwrap()).unwrap();
    assert_eq!(back, a);
    let empty = viewdat::Encoder::new()
        .action(&server("x").optimistic(Vec::<viewdat::Op>::new()).into())
        .unwrap()
        .unwrap();
    assert_eq!(empty, r#"{"do":"server","event":"x"}"#);
}
