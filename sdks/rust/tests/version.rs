//! Catalog-version checks (catalog-format §3), mirroring sdks/typescript/test/version.test.tsx.

mod support;

use support::shop::*;
use support::{Lines, shop_catalog};
use viewdat::{
    Catalog, Document, Encoder, Mode, Node, action, json, node, ops, sequence, server, state,
};

fn tree() -> Node {
    Stack::new()
        .id("root")
        .gap(Space::Md)
        .child(Carousel::new().id("new").child(Text::new("inside")))
        .child(
            Carousel::new()
                .id("new-fb")
                .fallback(Text::new("Update the app").lines(2))
                .child(Text::new("inside")),
        )
        .child(Text::new("hi").id("t").lines(2).tone(Tone::Info))
        .child(
            Button::new("Go")
                .id("b")
                .busy(state("busy"))
                .on_press(server("go"))
                .on_long_press(server("more")),
        )
        .child(
            List::new()
                .id("l")
                .header(Text::new("h"))
                .footer(Text::new("f")),
        )
        .child(
            Button::new("Like")
                .id("h")
                .on_press(sequence(viewdat::actions![
                    HapticsImpact::new(HapticsImpactStyle::Light),
                    ToastShow::new("Liked").tone(Tone::Info),
                    server("like"),
                ])),
        )
        .child(
            Button::new("Buzz")
                .id("h2")
                .on_press(HapticsImpact::new(HapticsImpactStyle::Heavy)),
        )
        .into()
}

fn encode_doc(
    cat: &Catalog,
    version: u32,
    mode: Mode,
    root: Node,
) -> (viewdat::Result<serde_json::Value>, Lines) {
    let lines = Lines::default();
    let r = Encoder::with_catalog(cat)
        .version(version)
        .mode(mode)
        .logger(&lines)
        .document(&Document::new(root));
    (r.map(|t| serde_json::from_str(&t).unwrap()), lines)
}

#[test]
fn passes_everything_through_at_the_servers_version() {
    let cat = shop_catalog();
    let (doc, lines) = encode_doc(&cat, 15, Mode::Production, tree());
    assert!(doc.unwrap().to_string().contains("\"Carousel\""));
    assert!(lines.all().is_empty());
}

#[test]
fn strips_what_is_too_new_in_production_in_one_pass_and_logs_once() {
    let cat = shop_catalog();
    let (doc, lines) = encode_doc(&cat, 5, Mode::Production, tree());
    assert_eq!(
        doc.unwrap()["root"],
        json!({
            "type": "Stack", "id": "root", "props": { "gap": "md" },
            "children": [
                { "type": "Carousel", "id": "new-fb", "children": [{ "type": "Text", "props": { "text": "inside" } }], "fallback": { "type": "Text", "props": { "text": "Update the app" } } },
                { "type": "Text", "id": "t", "props": { "text": "hi" } },
                { "type": "Button", "id": "b", "props": { "label": "Go" }, "on": { "press": { "do": "server", "event": "go" } } },
                { "type": "List", "id": "l", "slots": { "header": [{ "type": "Text", "props": { "text": "h" } }] } },
                { "type": "Button", "id": "h", "props": { "label": "Like" }, "on": { "press": { "do": "sequence", "actions": [{ "do": "toast.show", "text": "Liked" }, { "do": "server", "event": "like" }] } } },
                { "type": "Button", "id": "h2", "props": { "label": "Buzz" } }
            ]
        })
    );
    let all = lines.all();
    assert_eq!(all.len(), 1, "{all:?}");
    for what in [
        "component Carousel needs shop@15",
        "prop Text.lines needs shop@7",
        "token tone.info needs shop@12",
        "prop Button.busy needs shop@6",
        "event Button.longPress needs shop@9",
        "slot List.footer needs shop@13",
        "app action haptics.impact needs shop@14",
    ] {
        assert!(all[0].contains(what), "missing {what:?} in {}", all[0]);
    }
    assert!(
        all[0].contains("(client has shop@5) at root.children[0]"),
        "{}",
        all[0]
    );
}

#[test]
fn errors_in_development_with_a_descriptive_message() {
    let cat = shop_catalog();
    let (r, _) = encode_doc(&cat, 5, Mode::Development, tree());
    let e = r.unwrap_err();
    assert_eq!(e.code(), "catalog_incompatible");
    assert!(
        e.message().contains("component Carousel needs shop@15 and has no valid fallback (client has shop@5) at root.children[0]"),
        "{}",
        e.message()
    );
    let mut e2 = Encoder::with_catalog(&cat).version(13);
    let r = e2.node(
        &Button::new("x")
            .on_press(HapticsImpact::new(HapticsImpactStyle::Light))
            .into(),
    );
    assert!(
        r.unwrap_err()
            .message()
            .contains("haptics.impact needs shop@14")
    );
    let r = e2.node(
        &Text::new("x")
            .tone(viewdat::Prop::raw(json!("purple")))
            .into(),
    );
    assert!(
        r.unwrap_err()
            .message()
            .contains("\"purple\" is not a tone token")
    );
}

#[test]
fn removes_a_node_whose_fallback_is_invalid_and_keeps_nested_valid_fallbacks() {
    let cat = shop_catalog();
    let lines = Lines::default();
    let mut e = Encoder::with_catalog(&cat)
        .version(5)
        .mode(Mode::Production)
        .logger(&lines);
    assert_eq!(
        e.node(&Carousel::new().fallback(Carousel::new()).into())
            .unwrap(),
        None
    );
    let kept = e
        .node(
            &Carousel::new()
                .fallback(Carousel::new().fallback(Text::new("x")))
                .into(),
        )
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&kept).unwrap(),
        json!({ "type": "Carousel", "fallback": { "type": "Carousel", "fallback": { "type": "Text", "props": { "text": "x" } } } })
    );
}

#[test]
fn checks_ops_dropped_nodes_drop_their_op_run_ops_update_handlers_and_transitions() {
    let cat = shop_catalog();
    let lines = Lines::default();
    let mut e = Encoder::with_catalog(&cat)
        .version(13)
        .mode(Mode::Production)
        .logger(&lines);
    let out = e
        .ops(&viewdat::ops![
            ops::replace(Carousel::new().id("c")),
            ops::insert(
                "feed",
                [Node::from(Carousel::new()), Text::new("ok").into()],
            )
            .animate("scale"),
            ops::insert("feed", [Carousel::new()]),
            HapticsImpact::new(HapticsImpactStyle::Light),
            ops::update("b")
                .prop("label", "x")
                .on("press", HapticsImpact::new(HapticsImpactStyle::Light))
                .remove_on("longPress"),
            ops::remove("x").animate("fade"),
            ops::root(Carousel::new()),
            ops::empty_root().animate(true),
        ])
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&out).unwrap(),
        json!([
            { "op": "insert", "parent": "feed", "nodes": [{ "type": "Text", "props": { "text": "ok" } }], "animate": true },
            { "op": "update", "id": "b", "props": { "label": "x" }, "on": { "longPress": null } },
            { "op": "remove", "id": "x", "animate": "fade" },
            { "op": "root", "node": null, "animate": true }
        ])
    );
    assert_eq!(lines.all().len(), 1);
}

#[test]
fn validates_props_against_the_catalog_schemas_in_development() {
    let cat = shop_catalog();
    let mut e = Encoder::with_catalog(&cat)
        .version(15)
        .mode(Mode::Development);
    let msg = |r: viewdat::Result<Option<String>>| r.unwrap_err().message().to_owned();
    assert!(
        msg(e.node(&Badge::new(viewdat::Prop::raw(json!(1.5))).into())).contains("Badge.count")
    );
    assert!(msg(e.node(&node("Text").into())).contains("Text.text is required"));
    assert!(
        msg(e.node(
            &node("Text")
                .with_prop("text", "x")
                .with_child(Text::new("y"))
                .into()
        ))
        .contains("does not accept children")
    );
    assert!(
        msg(e.node(
            &node("Text")
                .with_prop("text", "x")
                .with_prop("colour", "red")
                .into()
        ))
        .contains("unknown prop Text.colour")
    );
    assert!(
        msg(e.node(
            &Stack::new()
                .child(Text::new("1").id("a"))
                .child(Text::new("2").id("a"))
                .into()
        ))
        .contains("duplicate id \"a\"")
    );
    assert!(
        msg(e.node(
            &Button::new("x")
                .on_press(action("toast.show").param("text", 3))
                .into()
        ))
        .contains("toast.show.text")
    );
    // References are the client's to resolve: they are not validated.
    let ok = e.node(&Badge::new(state("n")).into()).unwrap().unwrap();
    assert_eq!(ok, r#"{"type":"Badge","props":{"count":{"$state":"n"}}}"#);
}

#[test]
fn refuses_unexpanded_section_references_and_server_actions_in_run() {
    let cat = shop_catalog();
    let mut e = Encoder::with_catalog(&cat).mode(Mode::Production);
    assert!(
        e.node(&viewdat::section("x", ()).into())
            .unwrap_err()
            .message()
            .contains("unexpanded section reference \"x\"")
    );
    for action in [
        viewdat::Action::from(server("x")),
        sequence(vec![viewdat::Action::from(server("x"))]),
    ] {
        let run = viewdat::Op::from(action);
        assert!(
            e.ops(&[run])
                .unwrap_err()
                .message()
                .contains("run can't dispatch a server action")
        );
    }
}

#[test]
fn answers_426_when_the_document_root_itself_is_too_new() {
    let cat = shop_catalog();
    let (r, _) = encode_doc(&cat, 5, Mode::Production, Carousel::new().into());
    let e = r.unwrap_err();
    assert_eq!((e.code(), e.status()), ("upgrade_required", 426));
}

#[test]
fn part_version_reads_the_parts_table() {
    let cat = Catalog::from_value(serde_json::json!({
        "name": "shop", "version": 14, "minProtocol": "1.0", "components": {},
        "parts": { "acme-menu": { "5": 12, "7": 14 } }
    }))
    .unwrap();
    assert_eq!(cat.part_version("acme-menu", None), Some(7));
    assert_eq!(cat.part_version("acme-menu", Some(13)), Some(5));
    assert_eq!(cat.part_version("acme-menu", Some(11)), None);
    assert_eq!(cat.part_version("std", None), None);
}

#[test]
fn a_client_catalog_is_refused() {
    let json = r#"{"name":"shop","version":1,"client":true,"components":{}}"#;
    let e = viewdat::Catalog::from_json(json).err().unwrap();
    assert!(e.to_string().contains("client catalog"));
}
