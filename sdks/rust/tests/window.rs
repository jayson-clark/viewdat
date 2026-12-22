//! The windowing helper for feeds.

mod support;

use viewdat::{Op, feed_window, node, ops, server};

#[test]
fn feed_window_is_the_hand_written_ops_of_a_page_load() {
    let page = |n: i64| node("Stack").with_id(format!("page-{n}"));
    let hole = |n: i64| node("PagePlaceholder").with_id(format!("page-{n}"));
    let more = |n: i64| server("feed.more").arg("page", n);
    let by_hand = |n: i64| -> Vec<Op> {
        let mut out = ops![ops::insert("feed", [page(n)])];
        if n - 5 >= 0 {
            out.push(ops::replace(hole(n - 5)).if_exists().into());
        }
        out.push(ops::update("feed").on("endReached", more(n + 1)).into());
        out
    };
    for n in [1, 4, 5, 6, 40] {
        let w: Vec<Op> = feed_window("feed", n, page(n), 5, hole)
            .next(Some(more(n + 1)))
            .into();
        assert_eq!(w, by_hand(n), "page {n}");
    }
    // The last page removes the handler.
    let last = feed_window("feed", 6, page(6), 5, hole)
        .next(None::<viewdat::ServerAction>)
        .ops();
    assert_eq!(last[2], ops::update("feed").remove_on("endReached").into());
}
