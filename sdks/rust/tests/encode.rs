//! Encode conformance (spec/conformance/fixtures/encode): what a server sends
//! a client with an older catalog, through `App::handle`.

mod support;

use bytes::Bytes;
use serde_json::Value;
use support::{HandleBytes, Lines};
use viewdat::__private::jcs;
use viewdat::{App, Catalog, Ctx, Document, Mode, Op};

/// A fixture's catalog: a file in spec/conformance/catalogs, or inline.
pub fn catalog(v: &Value) -> Catalog {
    match v {
        Value::String(name) => Catalog::from_file(
            support::repo().join(format!("spec/conformance/catalogs/{name}.json")),
        )
        .unwrap(),
        inline => Catalog::from_value(inline.clone()).unwrap(),
    }
}

fn mode(fx: &Value) -> Mode {
    match fx["mode"].as_str() {
        Some("development") => Mode::Development,
        _ => Mode::Production,
    }
}

#[tokio::test]
async fn every_encode_fixture_matches() {
    if !support::has_spec() {
        return;
    }
    let fixtures = support::fixtures("encode");
    assert!(fixtures.len() >= 30, "{}", fixtures.len());
    let mut failures = Vec::new();
    for (name, fx) in &fixtures {
        let cat = catalog(&fx["catalog"]);
        let cat_name = cat.name().to_owned();
        let app = App::new(cat).mode(mode(fx)).logger(Lines::default());
        let batch = fx["as"].as_str() == Some("Batch");
        let input = fx["input"].clone();
        let (app, req) = if batch {
            let ops: Vec<Op> = input["ops"]
                .as_array()
                .unwrap()
                .iter()
                .map(|o| Op::from_json(o).unwrap())
                .collect();
            let app = app
                .view(
                    "/",
                    support::blank().event("fx.encode", move |_ctx: Ctx| {
                        let ops = ops.clone();
                        async move { ops }
                    }),
                )
                .build();
            let req = http::Request::post("http://viewdat.test/")
                .header("Content-Type", "application/json")
                .body(Bytes::from_static(br#"{"event":"fx.encode"}"#));
            (app, req)
        } else {
            let doc = Document::from_json(&input).unwrap();
            let path = input["path"].as_str().unwrap_or("/").to_owned();
            let app = app.view(&path, move |_ctx: Ctx| {
                let doc = doc.clone();
                async move { doc }
            });
            (
                app.build(),
                http::Request::get(format!("http://viewdat.test{path}")).body(Bytes::new()),
            )
        };
        let mut req = req.unwrap();
        let h = req.headers_mut();
        h.insert("Accept", "application/vnd.viewdat+json".parse().unwrap());
        h.insert("Viewdat-Protocol", "1.0".parse().unwrap());
        if let Some(v) = fx["client"].as_u64() {
            h.insert(
                "Viewdat-Catalog",
                format!("{cat_name}@{v}").parse().unwrap(),
            );
        }
        let res = app.handle_bytes(req).await;
        let status = res.status().as_u16();
        let body: Value = serde_json::from_slice(res.body()).unwrap_or(Value::Null);
        let exp = &fx["expect"];
        let ok = if status == 200 {
            let want = if batch {
                &exp["batch"]
            } else {
                &exp["document"]
            };
            !want.is_null() && jcs(&body) == jcs(want)
        } else {
            exp["status"].as_u64() == Some(status as u64) && body["error"]["code"] == exp["error"]
        };
        if !ok {
            failures.push(format!(
                "{name}: {}\n  expected {exp}\n  got      {status} {body}",
                fx["description"]
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n\n"));
}

fn responsive() -> Value {
    serde_json::from_str(
        &std::fs::read_to_string(support::repo().join("spec/conformance/catalogs/responsive.json"))
            .unwrap(),
    )
    .unwrap()
}

#[test]
fn a_catalog_lists_exactly_its_breakpoints() {
    if !support::has_spec() {
        return;
    }
    let cat = Catalog::from_value(responsive()).unwrap();
    assert_eq!(cat.breakpoints(), ["sm", "md", "lg", "xl"]);

    let mut missing_one = responsive();
    missing_one["breakpoints"] = serde_json::json!(["sm", "md", "lg"]);
    assert!(Catalog::from_value(missing_one).is_err());
    let mut repeated = responsive();
    repeated["breakpoints"] = serde_json::json!(["sm", "md", "lg", "lg"]);
    assert!(Catalog::from_value(repeated).is_err());
    let mut without_order = responsive();
    without_order.as_object_mut().unwrap().remove("breakpoints");
    assert!(Catalog::from_value(without_order).is_err());
    let mut without_group = responsive();
    without_group["tokens"]
        .as_object_mut()
        .unwrap()
        .remove("breakpoint");
    assert!(Catalog::from_value(without_group).is_err());
}

#[tokio::test]
async fn development_rejects_a_misplaced_min() {
    if !support::has_spec() {
        return;
    }
    for visible in [
        serde_json::json!({ "$env": "orientation", "min": "md" }),
        serde_json::json!({ "$env": "breakpoint", "eq": "md", "min": "md" }),
        serde_json::json!({ "$env": "breakpoint", "min": 2 }),
    ] {
        let doc = Document::from_json(&serde_json::json!({
            "viewdat": "1.0", "path": "/",
            "root": { "type": "Text", "props": { "text": "a" }, "visible": visible },
        }))
        .unwrap();
        let app = App::new(Catalog::from_value(responsive()).unwrap())
            .mode(Mode::Development)
            .logger(Lines::default())
            .view("/", move |_ctx: Ctx| {
                let doc = doc.clone();
                async move { doc }
            })
            .build();
        let req = http::Request::get("http://viewdat.test/")
            .header("Accept", "application/vnd.viewdat+json")
            .header("Viewdat-Protocol", "1.0")
            .body(Bytes::new())
            .unwrap();
        let res = app.handle_bytes(req).await;
        let body: Value = serde_json::from_slice(res.body()).unwrap();
        assert_eq!(res.status().as_u16(), 500, "{visible}: {body}");
        assert_eq!(body["error"]["code"], "invalid_output", "{visible}");
    }
}

#[test]
#[should_panic(expected = "min is only allowed")]
fn min_is_only_for_breakpoints() {
    let _ = viewdat::env("orientation").min("md");
}

#[test]
#[should_panic(expected = "eq or min")]
fn min_and_eq_dont_combine() {
    let _ = viewdat::env("breakpoint").eq("sm").min("md");
}
