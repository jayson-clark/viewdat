#![cfg(feature = "remote")]
//! Remote sections: how a platform's output is rewritten (sections §8.2), and the conformance fixtures (spec/conformance/fixtures/remote).

mod support;

use serde_json::{Value, json};
use support::fixtures;
use viewdat::__private::{Rewriter, is_platform_path, jcs, split_section_id};

#[test]
fn rewrites_ops_and_actions_keeps_literals_and_env_references_and_drops_host_ops() {
    let rw = Rewriter::new("acme", "/menu/5");
    let got = rw.ops(
        json!([
            { "op": "insert", "parent": "list", "at": { "after": "i1" }, "nodes": [{ "type": "MenuItem", "id": "i3", "visible": { "$env": "breakpoint", "eq": "lg" } }] },
            { "op": "move", "id": "i3", "parent": "list", "at": { "before": "i1" } },
            { "op": "setState", "values": { "a": { "$state": "b" }, "c": { "$literal": { "$state": "x" } } } },
            { "op": "subscribe", "channel": "menu:5" },
            { "op": "meta", "values": { "title": "x" } },
            { "op": "theme", "theme": null },
            { "op": "root", "node": null },
            { "op": "run", "action": { "do": "sequence", "actions": [
                { "do": "toggleState", "key": "open" },
                { "do": "refresh", "keep": ["q"] },
                { "do": "apply", "ops": [{ "op": "remove", "id": "i1" }] },
                { "do": "navigate", "to": "/x" }
            ] } }
        ])
        .as_array()
        .unwrap()
        .clone(),
    )
    .unwrap();
    assert_eq!(
        Value::Array(got),
        json!([
            { "op": "insert", "parent": "acme/list", "at": { "after": "acme/i1" }, "nodes": [{ "type": "MenuItem", "id": "acme/i3", "visible": { "$env": "breakpoint", "eq": "lg" } }] },
            { "op": "move", "id": "acme/i3", "parent": "acme/list", "at": { "before": "acme/i1" } },
            { "op": "setState", "values": { "acme/a": { "$state": "acme/b" }, "acme/c": { "$literal": { "$state": "acme/x" } } } },
            { "op": "subscribe", "channel": "acme/menu:5" },
            { "op": "run", "action": { "do": "sequence", "actions": [
                { "do": "toggleState", "key": "acme/open" },
                { "do": "refresh", "keep": ["acme/q"] },
                { "do": "apply", "ops": [{ "op": "remove", "id": "acme/i1" }] },
                { "do": "navigate", "to": "/x" }
            ] } }
        ])
    );
}

#[test]
fn keeps_the_platforms_own_section_id_behind_its_path_and_reads_it_back() {
    let rw = Rewriter::new("acme", "/menu/5");
    let action = json!({
        "do": "server", "event": "e.v", "sectionId": "recs",
        "optimistic": [{ "op": "remove", "id": "i1" }],
        "onError": { "do": "setState", "values": { "err": true } }
    });
    assert_eq!(
        rw.action(action).unwrap(),
        json!({
            "do": "server", "event": "acme/e.v", "sectionId": "/menu/5#recs",
            "optimistic": [{ "op": "remove", "id": "acme/i1" }],
            "onError": { "do": "setState", "values": { "acme/err": true } }
        })
    );
    let e = split_section_id(Some("/menu/5#recs")).unwrap();
    assert_eq!(
        (e.path.as_str(), e.section_id.as_deref()),
        ("/menu/5", Some("recs"))
    );
    let e = split_section_id(Some("/menu/5")).unwrap();
    assert_eq!((e.path.as_str(), e.section_id), ("/menu/5", None));
    for bad in [
        "menu",
        "//evil.test/x",
        "/a\\b",
        "/a\u{0}",
        "/a/../b",
        "/a/%2e%2E",
        "/%zz",
        "/%ff",
    ] {
        let e = split_section_id(Some(bad)).unwrap_err();
        assert!(
            e.message().contains("platform path"),
            "{bad}: {}",
            e.message()
        );
    }
    assert!(is_platform_path("/a?b=../c"));
    assert!(is_platform_path("/a/..."));
    assert!(!is_platform_path("/a/..?x"));
}

#[test]
fn remote_conformance_fixtures() {
    let all = fixtures("remote");
    for (name, fx) in &all {
        if let Some(envelopes) = fx["envelopes"].as_array() {
            for e in envelopes {
                let sid = e["sectionId"].as_str().unwrap();
                match e["error"].as_str() {
                    Some(code) => {
                        let err = split_section_id(Some(sid)).unwrap_err();
                        assert_eq!(err.code(), code, "{name}: {sid:?}");
                    }
                    None => {
                        let got = split_section_id(Some(sid))
                            .unwrap_or_else(|err| panic!("{name}: {sid:?}: {err}"));
                        let mut want = json!({ "path": got.path });
                        if let Some(s) = got.section_id {
                            want["sectionId"] = Value::from(s);
                        }
                        assert_eq!(jcs(&want), jcs(&e["expect"]), "{name}: {sid:?}");
                    }
                }
            }
            continue;
        }
        let rw = Rewriter::new(
            fx["namespace"].as_str().unwrap(),
            fx["path"].as_str().unwrap(),
        );
        if fx["limits"].is_object() {
            check_limits(fx);
            continue;
        }
        if let Some(list) = fx["refused"].as_array() {
            for r in list {
                let ok = if let Some(n) = r.get("node") {
                    rw.node(n.clone()).is_ok()
                } else if let Some(o) = r.get("op") {
                    rw.op(o.clone()).is_ok()
                } else if let Some(d) = r.get("document") {
                    rw.document(d.clone()).is_ok()
                } else {
                    rw.action(r["action"].clone()).is_ok()
                };
                assert!(!ok, "{name}: {r} was accepted");
            }
            continue;
        }
        let got = if fx.get("document").is_some() {
            let d = rw.document(fx["document"].clone()).unwrap();
            json!({ "root": d.root, "state": d.state, "channels": d.channels })
        } else if let Some(list) = fx["ops"].as_array() {
            Value::Array(rw.ops(list.clone()).unwrap())
        } else {
            let actions = fx["actions"].as_array().unwrap().iter();
            actions.map(|a| rw.action(a.clone()).unwrap()).collect()
        };
        assert_eq!(
            jcs(&got),
            jcs(&fx["expect"]),
            "{name}: {}",
            fx["description"]
        );
    }
    if support::has_spec() {
        assert_eq!(all.len(), 8, "the remote fixtures");
    }
}

/// At each limit the output is taken; one past it, refused.
fn check_limits(fx: &Value) {
    let ns = fx["namespace"].as_str().unwrap();
    let path = fx["path"].as_str().unwrap();
    let max = |k: &str| fx["limits"][k].as_u64().unwrap() as usize;
    let doc = |d: Value| Rewriter::new(ns, path).document(d).map(|_| ());
    let batch = |ops: Vec<Value>| Rewriter::new(ns, path).batch(ops).map(|_| ());
    let nodes = |n: usize| vec![json!({ "type": "A" }); n];
    let chain = |n: usize| {
        (1..n).fold(
            json!({ "type": "A" }),
            |c, _| json!({ "type": "A", "fallback": c }),
        )
    };
    let empty = format!(r#"{{"root":null,"state":{{"{ns}/x":""}},"channels":[]}}"#).len();
    let names = |first: usize| -> Vec<String> {
        (0..max("channelBytes") / 256)
            .map(|i| format!("{i:c<w$}", w = if i == 0 { first } else { 249 }))
            .collect()
    };
    type Case<'a> = (&'a str, Box<dyn Fn(usize) -> viewdat::Result<()> + 'a>);
    let cases: Vec<Case<'_>> = vec![
        (
            "nodes",
            Box::new(|n| {
                doc(json!({ "root": { "type": "A", "children": nodes(max("nodes") - 1 + n) } }))
            }),
        ),
        (
            "nodes of a batch",
            Box::new(|n| {
                batch(vec![
                    json!({ "op": "insert", "parent": "l", "nodes": nodes(max("nodes") - 1 + n) }),
                    json!({ "op": "replace", "id": "x", "node": { "type": "A" } }),
                ])
            }),
        ),
        (
            "treeDepth",
            Box::new(|n| doc(json!({ "root": chain(max("treeDepth") + n) }))),
        ),
        (
            "bytes",
            Box::new(|n| {
                let x = "é".repeat(100) + &"x".repeat(max("bytes") - empty - 200 + n);
                doc(json!({ "root": null, "state": { "x": x } }))
            }),
        ),
        (
            "ops",
            Box::new(|n| batch(vec![json!({ "op": "remove", "id": "x" }); max("ops") + n])),
        ),
        (
            "channels",
            Box::new(|n| {
                let c: Vec<String> = (0..max("channels") + n).map(|i| format!("c{i}")).collect();
                doc(json!({ "root": null, "channels": c }))
            }),
        ),
        (
            "channels of a batch",
            Box::new(|n| {
                batch(
                    (0..max("channels") + n)
                        .map(|i| json!({ "op": "subscribe", "channel": format!("c{i}") }))
                        .collect(),
                )
            }),
        ),
        (
            "channelBytes",
            Box::new(|n| doc(json!({ "root": null, "channels": names(249 + n) }))),
        ),
    ];
    for (what, make) in &cases {
        make(0).unwrap_or_else(|e| panic!("{what}: {e}"));
        assert_eq!(make(1).expect_err(what).code(), "remote_failed", "{what}");
    }
    // One channel named twice counts once.
    let d = json!({ "root": null, "channels": vec!["c"; max("channels") + 1] });
    let d = Rewriter::new(ns, path).document(d).unwrap();
    assert_eq!(d.channels, [format!("{ns}/c")]);
    let size = max("pathBytes");
    let long = |n: usize| format!("/{}{}", "é".repeat(10), "a".repeat(size - 21 + n));
    assert!(is_platform_path(&long(0)));
    assert!(!is_platform_path(&long(1)));
    // The path goes into every action, so a small document can't become a huge one.
    let press = json!({ "type": "A", "on": { "press": { "do": "server", "event": "a" } } });
    let many = vec![press; 1 + max("bytes") / size];
    let e = Rewriter::new(ns, format!("/{}", "a".repeat(size - 1)))
        .document(json!({ "root": { "type": "A", "children": many } }))
        .unwrap_err();
    assert!(e.message().contains("bytes"), "{e}");
}
