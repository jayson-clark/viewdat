//! The user's identity (protocol §14): what an app without one can and can't do.

mod support;

use bytes::Bytes;
use std::borrow::Cow;
use support::{HandleBytes, Lines, shop_catalog};
use viewdat::{App, AppHandle, Ctx, Document, Error, Mode, ViewdatUser, node};

struct Anonymous;

impl ViewdatUser for Anonymous {
    fn id(&self) -> Option<Cow<'_, str>> {
        None
    }
}

struct EmptyId;

impl ViewdatUser for EmptyId {
    fn id(&self) -> Option<Cow<'_, str>> {
        Some(Cow::Borrowed(""))
    }
}

/// Identity is resolved on first use (protocol §14): a user without one works until something asks.
#[tokio::test]
async fn a_user_without_identity_works_until_something_asks_for_it() {
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(Anonymous) })
        .view("/", |_ctx: Ctx| async {
            Document::new(node("Text").with_prop("text", "x"))
        })
        .build();
    let res = app
        .handle_bytes(http::Request::get("/").body(Bytes::new()).unwrap())
        .await;
    assert_eq!(res.status(), 200);
}

#[tokio::test]
async fn a_user_without_identity_is_a_500_configuration_error_unless_identity_is_set() {
    let lines = Lines::default();
    let view = |ctx: Ctx| async move {
        Ok::<_, Error>(Document::new(
            node("Text").with_prop("text", ctx.identity()?),
        ))
    };
    let app = App::new(shop_catalog())
        .mode(Mode::Development)
        .logger(lines.clone())
        .auth(|_ctx: Ctx| async { Ok(Anonymous) })
        .view("/", view)
        .build();
    let res = app
        .handle_bytes(http::Request::get("/").body(Bytes::new()).unwrap())
        .await;
    assert_eq!(res.status(), 500);
    assert!(
        lines.joined().contains("App::identity"),
        "{}",
        lines.joined()
    );

    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(Anonymous) })
        .identity(|_u: &Anonymous| "fixed".to_owned())
        .view("/", |ctx: Ctx| async move {
            Ok::<_, Error>(Document::new(
                node("Text").with_prop("text", ctx.identity()?),
            ))
        })
        .build();
    let doc = app.test().view("/").await.unwrap();
    assert_eq!(doc.doc()["root"]["props"]["text"], "fixed");
}

/// An empty id is not an identity: a request that needs one fails.
#[tokio::test]
async fn an_empty_identity_is_a_500_configuration_error() {
    let view = |ctx: Ctx| async move {
        Ok::<_, Error>(Document::new(
            node("Text").with_prop("text", ctx.identity()?),
        ))
    };
    let get = |app: AppHandle| async move {
        app.handle_bytes(http::Request::get("/").body(Bytes::new()).unwrap())
            .await
            .status()
    };
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(EmptyId) })
        .view("/", view)
        .build();
    assert_eq!(get(app).await, 500);
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(Anonymous) })
        .identity(|_u: &Anonymous| String::new())
        .view("/", view)
        .build();
    assert_eq!(get(app).await, 500);
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .auth(|_ctx: Ctx| async { Ok(serde_json::json!({ "id": "" })) })
        .view("/", view)
        .build();
    assert_eq!(get(app).await, 500);
}
