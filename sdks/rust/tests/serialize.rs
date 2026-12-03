//! Serialize conformance: each spec/conformance/fixtures/serialize fixture,
//! built from its description with the generated builders, must equal
//! `expect` byte for byte after JCS (RFC 8785).

mod support;

use support::shop::*;
use viewdat::__private::jcs;
use viewdat::{
    Action, Concurrency, Document, Encoder, Mode, Op, Position, Presentation, Value, env, json,
    literal, navigate, node, ops, refresh, server, state,
};

enum Built {
    Node(viewdat::Node),
    Document(Document),
    Batch(Vec<Op>),
    Action(Action),
    Op(Op),
}

fn build(name: &str) -> Built {
    match name {
        "concurrency-key-row" => Built::Node(
            Button::new("Remove")
                .id("remove-B")
                .on_press(
                    server("cart.remove")
                        .args(json!({ "sku": "B" }))
                        .send_none()
                        .concurrency(Concurrency::Drop)
                        .concurrency_key("remove-B"),
                )
                .into(),
        ),
        "defaults-omitted" => Built::Node(
            Stack::new()
                .visible(true)
                .child(
                    Button::new("Orders").on_press(
                        navigate("/orders")
                            .presentation(Presentation::Push)
                            .replace_when(false),
                    ),
                )
                .child(
                    Button::new("Pay").on_press(
                        server("pay.submit")
                            .send_none()
                            .concurrency(Concurrency::Queue),
                    ),
                )
                .child(
                    Text::new("Pro only")
                        .visible(state("plan").eq("pro"))
                        .fallback(Text::new("")),
                )
                .into(),
        ),
        "document-with-state-and-meta" => Built::Document(
            Document::new(
                Stack::new()
                    .id("root")
                    .gap(Space::Md)
                    .child(TextField::new(state("promo")).placeholder("Promo code")),
            )
            .with_path("/cart")
            .with_state("promo", "")
            .with_meta("title", "Cart"),
        ),
        "event-response-batch" => Built::Batch(viewdat::ops![
            ops::remove("item-A").if_exists(),
            ops::insert("feed", [Post::new().id("p9")])
                .slot("children")
                .at(Position::End),
            ops::insert("feed", [Text::new("New")])
                .slot("header")
                .at(Position::Start),
            ops::replace_with("total", Text::new("$8")),
            ops::set_state(json!({ "applying": false })),
            ToastShow::new("Removed"),
        ]),
        "literal-and-negation" => Built::Node(
            Text::new(literal(json!({ "$state": "not a ref" })))
                .visible(state("hidden").not())
                .into(),
        ),
        "optimistic-like" => Built::Node(
            LikeButton::new(state("liked-42"))
                .id("like-42")
                .on_press(
                    server("post.setLike")
                        .args(json!({ "id": 42 }))
                        .send(["liked-42"])
                        .concurrency(Concurrency::Latest)
                        .optimistic([ops::set_state(
                            json!({ "liked-42": state("liked-42").not() }),
                        )]),
                )
                .into(),
        ),
        "optimistic-remove-row" => Built::Node(
            Button::new("Remove")
                .id("remove-A")
                .on_press(
                    server("cart.remove")
                        .args(json!({ "sku": "A" }))
                        .concurrency(Concurrency::Drop)
                        .concurrency_key("remove-A")
                        .optimistic(viewdat::ops![
                            ops::remove("item-A").animate(true),
                            ops::update("cart-badge").prop("count", 1),
                        ]),
                )
                .into(),
        ),
        "search-field" => Built::Node(
            SearchField::new(state("q"))
                .on_change(
                    server("search")
                        .send(["q"])
                        .debounce(250)
                        .concurrency(Concurrency::Latest),
                )
                .on_submit(navigate("/search").presentation(Presentation::Sheet))
                .into(),
        ),
        "server-event-button" => Built::Node(
            // The untyped builder, as hand-written (non-generated) code builds it.
            node("Button")
                .with_id("remove-A")
                .with_prop("label", "Remove")
                .with_prop("busy", state("removing-A"))
                .with_on(
                    "press",
                    server("cart.remove")
                        .args(json!({ "sku": "A" }))
                        .pending("removing-A")
                        .concurrency(Concurrency::Drop),
                )
                .into(),
        ),
        "omit-concurrency-key-equal-to-event" => {
            Built::Action(server("cart.remove").concurrency_key("cart.remove").into())
        }
        "omit-once-false" => Built::Action(server("impression").into()),
        "omit-refresh-keep-empty" => Built::Action(refresh().keep(Vec::<String>::new()).into()),
        "keep-empty-args" => Built::Action(server("cart.clear").args(json!({})).into()),
        "omit-animate-false" => Built::Op(ops::remove("row-1").animate(false).into()),
        "omit-navigate-replace-false" => {
            Built::Op(viewdat::navigate("/orders").replace_when(false).into())
        }
        "keep-update-visible-true" => Built::Op(ops::update("promo").visible(true).into()),
        "env-and-theme#0" => Built::Node(Stack::new().visible(env("breakpoint").eq("md")).into()),
        "env-and-theme#1" => Built::Node(
            Text::new(env("colorScheme"))
                .visible(env("reducedMotion"))
                .into(),
        ),
        "env-and-theme#2" => Built::Node(
            Stack::new()
                .visible(env("breakpoint").eq("sm").not())
                .into(),
        ),
        "env-and-theme#3" => Built::Node(
            Button::new("Go")
                .on_press(
                    server("x.go")
                        .arg("bp", env("breakpoint"))
                        .arg("landscape", env("orientation").eq("landscape")),
                )
                .into(),
        ),
        "env-and-theme#4" => Built::Document(
            Document::new(Text::new("x"))
                .with_path("/x")
                .with_theme("brand@7"),
        ),
        "env-and-theme#5" => Built::Op(ops::theme("brand@7")),
        "env-and-theme#6" => Built::Op(ops::reset_theme()),
        "env-and-theme#7" => Built::Batch(viewdat::ops![
            ops::theme("seasonal.2026"),
            ops::meta(json!({ "title": "x" })),
        ]),
        "env-min#0" => Built::Node(Stack::new().visible(env("breakpoint").min("md")).into()),
        "env-min#1" => Built::Node(
            Stack::new()
                .visible(env("breakpoint").min("lg").not())
                .into(),
        ),
        "empty-document" => Built::Document(
            Document::empty()
                .with_path("/regions/announcement")
                .with_channel("announcements/site-42")
                .with_state("seen", false),
        ),
        "root-op" => Built::Op(
            ops::root(Text::new("Sale").id("flash"))
                .animate(true)
                .into(),
        ),
        "root-op-null" => Built::Op(ops::empty_root().into()),
        other => panic!("no builder for serialize fixture {other}"),
    }
}

fn kind(b: &Built) -> &'static str {
    match b {
        Built::Node(_) => "Node",
        Built::Document(_) => "Document",
        Built::Batch(_) => "Batch",
        Built::Action(_) => "Action",
        Built::Op(_) => "Op",
    }
}

/// Canonical JSON without catalog checks (the builders' `Serialize`).
fn canonical(b: &Built) -> Value {
    match b {
        Built::Node(n) => serde_json::to_value(n).unwrap(),
        Built::Document(d) => serde_json::to_value(d).unwrap(),
        Built::Batch(ops) => json!({ "ops": ops }),
        Built::Action(a) => serde_json::to_value(a).unwrap(),
        Built::Op(o) => serde_json::to_value(o).unwrap(),
    }
}

/// Through the catalog-checking encoder, as a server response would be.
fn checked(b: &Built, validate: bool, mode: Mode) -> Value {
    let cat = support::shop_catalog();
    let mut e = Encoder::with_catalog(&cat).mode(mode).validate(validate);
    let text = match b {
        Built::Node(n) => e.node(n).unwrap().unwrap(),
        Built::Document(d) => e.document(d).unwrap(),
        Built::Batch(ops) => format!("{{\"ops\":{}}}", e.ops(ops).unwrap()),
        Built::Action(a) => e.action(a).unwrap().unwrap(),
        Built::Op(o) => {
            let text = e.ops(std::slice::from_ref(o)).unwrap();
            let batch: Vec<Value> = serde_json::from_str(&text).unwrap();
            batch.into_iter().next().unwrap().to_string()
        }
    };
    serde_json::from_str(&text).unwrap()
}

#[test]
fn every_serialize_fixture_matches() {
    if !support::has_spec() {
        return;
    }
    let fixtures = support::fixtures("serialize");
    assert!(
        fixtures.len() >= 8,
        "found {} serialize fixtures",
        fixtures.len()
    );
    for (name, fx) in &fixtures {
        let built = build(name);
        // `$env` is checked against the catalog in development only, and the shop catalog has no breakpoint group.
        let mode = if name.starts_with("env-and-theme") || name.starts_with("env-min") {
            Mode::Production
        } else {
            Mode::Development
        };
        assert_eq!(
            kind(&built),
            fx.get("as").and_then(Value::as_str).unwrap_or("Node"),
            "{name}: as"
        );
        let expect = jcs(&fx["expect"]);
        assert_eq!(
            jcs(&canonical(&built)),
            expect,
            "{name}: {}",
            fx["description"]
        );
        // The literal fixture puts an object in Text.text, which full validation rightly rejects.
        assert_eq!(
            jcs(&checked(&built, name != "literal-and-negation", mode)),
            expect,
            "{name} (catalog-checking encoder)"
        );
    }
}

#[test]
fn wire_text_is_byte_identical_to_json_stringify_order() {
    // The encoder writes fields in the TS SDK's order, so even the raw text matches.
    let n: viewdat::Node = Button::new("Go")
        .id("b")
        .on_press(server("go").pending("p"))
        .into();
    let text = Encoder::new().node(&n).unwrap().unwrap();
    assert_eq!(
        text,
        r#"{"type":"Button","id":"b","props":{"label":"Go"},"on":{"press":{"do":"server","event":"go","pending":"p"}}}"#
    );
}
