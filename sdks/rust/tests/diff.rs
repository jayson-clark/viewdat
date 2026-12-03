//! Diff conformance: each spec/conformance/fixtures/diff fixture, built from its
//! `before` and `after`, must produce `expect` byte for byte after JCS (RFC 8785),
//! or fail when `error` is true.

mod support;

use viewdat::__private::{jcs, source_ops};
use viewdat::{Node, diff};

#[test]
fn every_diff_fixture_matches() {
    let fixtures = support::fixtures("diff");
    if fixtures.is_empty() {
        return;
    }
    assert!(fixtures.len() >= 10);
    for (name, fx) in fixtures {
        let before = Node::from_json(&fx["before"]).unwrap();
        let after = Node::from_json(&fx["after"]).unwrap();
        let result = diff(&before, &after);
        let what = format!("{name}: {}", fx["description"]);
        if fx.get("error").and_then(|e| e.as_bool()) == Some(true) {
            assert!(result.is_err(), "{what}: expected an error");
        } else {
            let ops = result.unwrap_or_else(|e| panic!("{what}: {e}"));
            assert_eq!(
                jcs(&serde_json::from_str(&source_ops(&ops).unwrap()).unwrap()),
                jcs(&fx["expect"]),
                "{what}"
            );
        }
    }
}
