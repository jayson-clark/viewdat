#![cfg(feature = "schema")]
//! The section manifest (sections §6) beyond the conformance fixtures.

mod support;

use serde::Deserialize;
use serde_json::Value;
use support::{HandleBytes, shop_catalog};
use viewdat::{App, Ctx, Error, JsonSchema, SectionDef, SectionParams, json, node};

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

/// 64 levels of nodes (protocol §11) are three times as many of JSON.
#[tokio::test]
async fn a_document_to_preview_may_have_64_levels_of_nodes_but_not_nest_without_end() {
    let app = App::new(shop_catalog())
        .logger(support::Lines::default())
        .auth(|_ctx: Ctx| async { Ok(String::new()) })
        .authorize_preview(|_ctx: Ctx| async { true })
        .build();
    for (levels, status) in [(64, 200), (300, 400), (20_000, 400)] {
        let open = r#"{"type":"List","slots":{"header":["#.repeat(levels - 1);
        let root = format!(r#"{open}{{"type":"Text"}}{}"#, "]}}".repeat(levels - 1));
        let body = format!(r#"{{"document":{{"path":"/","root":{root}}}}}"#);
        let headers = [
            ("Viewdat-Protocol", "1.0"),
            ("Content-Type", "application/json"),
        ];
        let req = support::post("/_viewdat/preview", &headers, body);
        assert_eq!(app.handle_bytes(req).await.status(), status, "{levels}");
    }
}
