#![cfg(feature = "schema")]
//! Args conformance: each spec/conformance/fixtures/args fixture names a
//! shape; a Rust app declares it as a serde struct that derives a JSON Schema
//! (`schemars`) for the checks serde types can't express (ranges, patterns,
//! lengths). Cases run through real event dispatch in both modes.

mod support;

use serde::Deserialize;
use support::shop_catalog;
use viewdat::{App, AppHandle, Args, Ctx, Error, JsonSchema, Mode, Value, ops};

#[derive(Debug, Deserialize, JsonSchema)]
#[allow(dead_code)]
struct Item {
    #[schemars(regex(pattern = r"^[A-Z]+$"))]
    sku: String,
    #[schemars(range(min = 1))]
    qty: u32,
    #[schemars(length(max = 10))]
    note: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum Sort {
    Price,
    Name,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[allow(dead_code)]
struct Range {
    min: f64,
    max: f64,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[allow(dead_code)]
struct Filter {
    #[schemars(length(min = 1, max = 3))]
    tags: Vec<String>,
    sort: Option<Sort>,
    range: Option<Range>,
    exact: Option<bool>,
}

fn app(mode: Mode) -> AppHandle {
    App::new(shop_catalog())
        .mode(mode)
        .view(
            "/cart",
            support::blank()
                .event("cart.add", |_ctx: Ctx, Args(item): Args<Item>| async move {
                    Ok::<_, Error>(vec![ops::remove(format!("row-{}", item.sku))])
                })
                .event(
                    "cart.filter",
                    |_ctx: Ctx, Args(_f): Args<Filter>| async move {
                        Ok::<_, Error>(Vec::<viewdat::Op>::new())
                    },
                ),
        )
        .build()
}

async fn accepted_by(app: &AppHandle, event: &str, args: &Value) -> bool {
    match app.test().event("/cart", event).args(args).await {
        Ok(_) => true,
        Err(e) => {
            assert_eq!((e.code(), e.status()), ("invalid_args", 400), "{args}");
            false
        }
    }
}

#[tokio::test]
async fn every_args_fixture_matches() {
    if !support::has_spec() {
        return;
    }
    let fixtures = support::fixtures("args");
    assert!(!fixtures.is_empty());
    // Production rejects exactly what development does.
    for app in [app(Mode::Development), app(Mode::Production)] {
        for (name, fx) in &fixtures {
            let event = match fx["shape"].as_str() {
                Some("Item") => "cart.add",
                Some("Filter") => "cart.filter",
                other => panic!("{name}: no handler for the shape {other:?}"),
            };
            for case in fx["cases"].as_array().unwrap() {
                assert_eq!(
                    accepted_by(&app, event, &case["args"]).await,
                    case["valid"].as_bool().unwrap(),
                    "{name}: {} ({})",
                    case["name"],
                    case["args"]
                );
            }
        }
    }
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
#[allow(dead_code)]
struct Bulk {
    #[serde(default)]
    sorts: Vec<Sort>,
}

#[tokio::test]
async fn a_validation_message_lists_20_issues_and_has_a_limit() {
    let app = App::new(shop_catalog())
        .view(
            "/cart",
            support::blank()
                .event("bulk", |_ctx: Ctx, Args(_): Args<Bulk>| async {})
                .event("plain", |_ctx: Ctx, _: Bulk| async {}),
        )
        .build();
    let message = async |event: &str, args: Value| {
        let e = app.test().event("/cart", event).args(args).await;
        e.unwrap_err().message().to_owned()
    };
    let sorts = |n: usize| viewdat::json!({ "sorts": vec!["x"; n] });
    let all = message("bulk", sorts(20)).await;
    assert!(
        all.matches("sorts[").count() == 20 && !all.contains("more"),
        "{all}"
    );
    let some = message("bulk", sorts(5000)).await;
    assert!(
        some.matches("sorts[").count() == 20 && some.ends_with("; and 4980 more"),
        "{some}"
    );
    for event in ["bulk", "plain"] {
        let long = message(event, viewdat::json!({ "k".repeat(5000): 1 })).await;
        assert!(long.chars().count() < 4200 && long.ends_with('…'), "{long}");
    }
}

#[derive(Debug, Deserialize, JsonSchema)]
#[allow(dead_code)]
struct Promo {
    #[schemars(length(min = 3))]
    promo: String,
}

#[tokio::test]
async fn typed_state_is_schema_checked_in_every_mode() {
    let build = |mode| {
        App::new(shop_catalog())
            .mode(mode)
            .view(
                "/cart",
                support::blank().event("cart.promo", |ctx: Ctx| async move {
                    let _: Promo = ctx.state_validated()?;
                    Ok::<_, Error>(Vec::<viewdat::Op>::new())
                }),
            )
            .build()
    };
    let run = |app: AppHandle, promo: &str| {
        let state = viewdat::json!({ "promo": promo });
        async move { app.test().event("/cart", "cart.promo").state(state).await }
    };
    for mode in [Mode::Development, Mode::Production] {
        let e = run(build(mode), "x").await.unwrap_err();
        assert_eq!((e.code(), e.status()), ("invalid_state", 400));
        assert!(run(build(mode), "SAVE").await.is_ok());
    }
}
