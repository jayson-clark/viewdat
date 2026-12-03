//! The axum adapter: nesting, bodies, limits.
#![cfg(feature = "axum")]

mod support;

use axum::body::Body;
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::Value;
use support::shop::*;
use support::{Lines, shop_catalog};
use tower::ServiceExt;
use viewdat::{App, AppHandle, Ctx, Document, Mode, Route, json, ops};

#[derive(Deserialize)]
struct Echo {
    text: String,
}

fn app() -> AppHandle {
    App::new(shop_catalog())
        .mode(Mode::Development)
        .logger(Lines::default())
        .view(
            "/hello/:name",
            Route::new(|ctx: Ctx| async move {
                Document::new(Text::new(format!("Hello, {}", ctx.param("name").unwrap())).id("t"))
            })
            .event("hello.echo", |_ctx: Ctx, Echo { text }: Echo| async move {
                vec![ops::update("t").prop("text", text)]
            }),
        )
        .build()
}

async fn call(router: &axum::Router, req: http::Request<Body>) -> (u16, Value) {
    let res = router.clone().oneshot(req).await.unwrap();
    let status = res.status().as_u16();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn post(uri: &str, body: impl Into<Body>) -> http::Request<Body> {
    http::Request::post(uri)
        .header("Viewdat-Protocol", "1.0")
        .header("Content-Type", "application/json")
        .body(body.into())
        .unwrap()
}

#[tokio::test]
async fn nests_under_a_prefix_and_serves_views_and_events() {
    let router = axum::Router::new().nest_service("/ui", app().into_service());
    let (status, doc) = call(
        &router,
        http::Request::get("/ui/hello/ada?x=1")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(doc["path"], "/hello/ada?x=1");
    assert_eq!(doc["root"]["props"]["text"], "Hello, ada");

    let (status, body) = call(
        &router,
        post(
            "/ui/hello/ada",
            r#"{"event":"hello.echo","args":{"text":"hi"}}"#,
        ),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        body,
        json!({ "ops": [{ "op": "update", "id": "t", "props": { "text": "hi" } }] })
    );

    let (status, body) = call(
        &router,
        http::Request::get("/ui/nope").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (404, json!("not_found"))
    );
}

#[tokio::test]
async fn into_router_serves_every_path_and_enforces_the_body_limit() {
    let router = app().into_router();
    let (status, _) = call(
        &router,
        http::Request::get("/hello/x").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, 200);
    let huge = format!(
        r#"{{"event":"hello.echo","args":{{"text":"{}"}}}}"#,
        "x".repeat(2 * 1024 * 1024)
    );
    let (status, body) = call(&router, post("/hello/x", huge.clone())).await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (413, json!("payload_too_large"))
    );
    // Header problems are reported before the size, as without the adapter.
    let req = http::Request::post("/hello/x")
        .header("Content-Type", "application/json")
        .body(Body::from(huge))
        .unwrap();
    let (status, body) = call(&router, req).await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (400, json!("missing_protocol"))
    );
}

#[tokio::test]
async fn serves_over_tcp() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server =
        tokio::spawn(async move { axum::serve(listener, app().into_router()).await.unwrap() });
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    stream
        .write_all(b"GET /hello/tcp HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut buf = String::new();
    stream.read_to_string(&mut buf).await.unwrap();
    assert!(buf.starts_with("HTTP/1.1 200"), "{buf}");
    assert!(buf.contains("Hello, tcp"));
    server.abort();
}
