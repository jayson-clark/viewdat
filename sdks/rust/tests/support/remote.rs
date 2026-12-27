//! Two apps in one process, a platform and a host whose requests to the platform go straight into the platform app
//! (sections §8).

use super::{HandleBytes, Lines, json_of};
use bytes::Bytes;
use futures::future::BoxFuture;
use serde::Deserialize;
use serde_json::{Value, json};
use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;
use viewdat::{
    App, AppHandle, Catalog, Ctx, Dimension, Document, Error, Mode, Op, Remote, Route, SectionDef,
    node, ops, sealed, section, server, sign_batch, state,
};

pub const SECRET: &str = "remote-test-secret-0123456789abcdef0123456789";

pub fn menu_catalog() -> Catalog {
    Catalog::from_value(json!({
        "name": "acme-menu", "version": 3, "minProtocol": "1.0",
        "components": {
            "MenuList": { "since": 1, "props": { "type": "object", "properties": {} }, "children": true },
            "MenuItem": {
                "since": 2,
                "props": { "type": "object", "properties": { "label": { "type": "string" } } },
                "events": { "press": { "since": 2 } },
                "children": false
            }
        }
    }))
    .unwrap()
}

/// The host's catalog: acme-menu@3 adopted at shop@2.
pub fn shop_catalog() -> Catalog {
    Catalog::from_value(json!({
        "name": "shop", "version": 5, "minProtocol": "1.0",
        "components": {
            "Page": { "since": 1, "props": { "type": "object", "properties": {} }, "children": true },
            "MenuList": { "since": 2, "props": { "type": "object", "properties": {} }, "children": true },
            "MenuItem": {
                "since": 2,
                "props": { "type": "object", "properties": { "label": { "type": "string" } } },
                "events": { "press": { "since": 2 } },
                "children": false
            }
        },
        "parts": { "acme-menu": { "3": 2 } }
    }))
    .unwrap()
}

#[derive(Deserialize)]
struct Add {
    sku: String,
}

#[derive(Deserialize)]
struct Note {
    note: Option<String>,
}

#[derive(Deserialize)]
struct Buy {
    cents: u32,
}

pub type Transport = Arc<
    dyn Fn(http::Request<Bytes>) -> BoxFuture<'static, Result<http::Response<Bytes>, Infallible>>
        + Send
        + Sync,
>;

/// What the platform received: each request's headers and JSON body.
pub type Seen = Arc<Mutex<Vec<(http::HeaderMap, Option<Value>)>>>;

/// A platform app, and the transport that routes the host's requests into it.
pub struct Platform {
    pub transport: Transport,
    /// What the platform received: each request's headers and JSON body.
    pub seen: Seen,
    /// The next request is answered `503` with `Cache-Control: no-store`, without reaching the platform.
    pub fail_next: Arc<AtomicBool>,
}

impl Platform {
    pub fn transport(
        &self,
    ) -> impl Fn(
        http::Request<Bytes>,
    ) -> BoxFuture<'static, Result<http::Response<Bytes>, Infallible>>
    + Send
    + Sync
    + 'static {
        let t = self.transport.clone();
        move |req| t(req)
    }
}

pub fn platform(cache: Option<&str>, empty: bool) -> Platform {
    let mut route = Route::new(move |ctx: Ctx| async move {
        if empty {
            return Document::empty();
        }
        let store = ctx.param("store").unwrap_or_default().to_owned();
        Document::new(
            node("MenuList")
                .with_id("list")
                .with_child(
                    node("MenuItem")
                        .with_id("i1")
                        .with_prop("label", state("label"))
                        .with_on(
                            "press",
                            server("menu.add")
                                .arg("sku", "tea")
                                .pending("adding")
                                .send(["note"]),
                        ),
                )
                .with_child(
                    node("MenuItem")
                        .with_id("i2")
                        .with_on("press", server("menu.buy").arg("cents", 300).seal()),
                ),
        )
        .with_state("label", format!("Tea ({store})"))
        .with_channel(format!("menu:{store}"))
    })
    .varies([Dimension::Locale, Dimension::Catalog])
    .event("menu.add", |ctx: Ctx, a: Add| async move {
        let note: Note = ctx.state()?;
        Ok::<_, Error>(vec![
            Op::from(ops::update("i1").prop(
                "label",
                format!("{} added {}", a.sku, note.note.unwrap_or_default()),
            )),
            ops::set_state(json!({ "adding": false })),
        ])
    });
    if let Some(c) = cache {
        route = route.cache(c);
    }
    let app = App::new(menu_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .seal_keys([("p1", SECRET)])
        .view(
            "/menu/:store",
            route.event(
                "menu.buy",
                sealed(|_ctx: Ctx, b: Buy| async move {
                    if b.cents > 100 {
                        return Err(Error::new("menu.sold_out")
                            .with_status(409)
                            .with_message("Sold out")
                            .with_ops([ops::remove("i2")]));
                    }
                    Ok(Vec::<Op>::new())
                }),
            ),
        )
        .build();
    let seen: Seen = Arc::default();
    let fail_next = Arc::new(AtomicBool::new(false));
    let (log, fail) = (seen.clone(), fail_next.clone());
    let transport: Transport = Arc::new(move |req: http::Request<Bytes>| {
        let (app, log, fail) = (app.clone(), log.clone(), fail.clone());
        Box::pin(async move {
            if fail.swap(false, Ordering::SeqCst) {
                let mut res = http::Response::new(Bytes::from_static(b"down"));
                *res.status_mut() = http::StatusCode::SERVICE_UNAVAILABLE;
                res.headers_mut()
                    .insert("cache-control", http::HeaderValue::from_static("no-store"));
                return Ok(res);
            }
            let body =
                (!req.body().is_empty()).then(|| serde_json::from_slice(req.body()).unwrap());
            log.lock().unwrap().push((req.headers().clone(), body));
            Ok(app.handle_bytes(req).await)
        })
    });
    Platform {
        transport,
        seen,
        fail_next,
    }
}

#[derive(Deserialize)]
pub struct Store {
    pub store: String,
}

pub fn host_with(p: &Platform, extra: impl FnOnce(App) -> App) -> AppHandle {
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu")
        .headers(|_ctx: Ctx| async { Ok(vec![("Authorization", "Bearer visitor-token")]) })
        .publish_keys([("k1", SECRET)])
        .transport(p.transport());
    let menu = acme.clone();
    let app = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .remote(acme)
        .section(
            "menu",
            SectionDef::new(move |ctx: Ctx, p: Store| {
                let menu = menu.clone();
                async move { menu.view(&ctx, &format!("/menu/{}", p.store)).await }
            }),
        )
        .view(
            "/home",
            Route::new(|_ctx: Ctx| async {
                Document::new(
                    node("Page")
                        .with_id("page")
                        .with_child(section("menu", json!({ "store": "5" })).with_id("menu")),
                )
            })
            .varies([Dimension::Locale, Dimension::Catalog])
            .cache("max-age=300"),
        );
    extra(app).build()
}

pub fn host(p: &Platform) -> AppHandle {
    host_with(p, |a| a)
}

pub fn host_varying(p: &Platform, mode: Mode) -> AppHandle {
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(p.transport());
    let menu = acme.clone();
    let menu_ref = || {
        section("menu", json!({ "store": "5" }))
            .with_id("menu")
            .with_fallback(node("Page").with_id("menu"))
    };
    App::new(shop_catalog())
        .mode(mode)
        .logger(Lines::default())
        .remote(acme)
        // Declares that it varies on nothing of its own: what the platform's answer varies on is added.
        .section(
            "menu",
            SectionDef::new(move |ctx: Ctx, p: Store| {
                let menu = menu.clone();
                async move { menu.view(&ctx, &format!("/menu/{}", p.store)).await }
            })
            .varies([]),
        )
        .view(
            "/whole",
            Route::new(|_ctx: Ctx| async {
                Document::new(section("menu", json!({ "store": "5" })))
            })
            .varies([Dimension::Catalog]),
        )
        .view(
            "/home",
            Route::new(move |_ctx: Ctx| async move {
                Document::new(node("Page").with_id("page").with_child(menu_ref()))
            })
            .varies([Dimension::Catalog])
            .cache("max-age=300")
            .event("reload", |_ctx: Ctx| async {
                vec![ops::replace(
                    section("menu", json!({ "store": "5" })).with_id("menu"),
                )]
            }),
        )
        .build()
}

/// A host whose platform answers every request with `status` and `body` (and `headers`).
pub fn host_answered(status: u16, headers: &[(&str, &str)], body: Value) -> AppHandle {
    host_answering(status, headers, body, Lines::default())
}

/// [`host_answered`], logging to `lines`.
pub fn host_answering(
    status: u16,
    headers: &[(&str, &str)],
    body: Value,
    lines: Lines,
) -> AppHandle {
    let headers: Vec<(String, String)> = headers
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    let acme = Remote::new("acme", "https://menu.acme.test", "acme-menu")
        .publish_keys([("k1", SECRET)])
        .transport(move |_req: http::Request<Bytes>| {
            let mut res = http::Response::new(Bytes::from(body.to_string()));
            *res.status_mut() = http::StatusCode::from_u16(status).unwrap();
            for (k, v) in &headers {
                res.headers_mut().insert(
                    http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                    http::HeaderValue::from_str(v).unwrap(),
                );
            }
            async move { Ok::<_, Infallible>(res) }
        });
    let menu = acme.clone();
    App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(lines)
        .max_body_bytes(4096)
        .remote(acme)
        .section(
            "menu",
            SectionDef::new(move |ctx: Ctx, p: Store| {
                let menu = menu.clone();
                async move { menu.view(&ctx, &p.store).await }
            }),
        )
        .view(
            "/home",
            Route::new(|ctx: Ctx| async move {
                let store = ctx.query("at").unwrap_or("/menu/5").to_owned();
                Document::new(
                    node("Page").with_id("page").with_child(
                        section("menu", json!({ "store": store }))
                            .with_id("menu")
                            .with_fallback(node("Page").with_id("fb")),
                    ),
                )
            }),
        )
        .build()
}

/// A platform that answers `body` to everything.
pub fn always(body: Value) -> Remote {
    Remote::new("acme", "https://menu.acme.test", "acme-menu").transport(
        move |_req: http::Request<Bytes>| {
            let res = http::Response::new(Bytes::from(body.to_string()));
            async move { Ok::<_, Infallible>(res) }
        },
    )
}

/// A host with a view of one remote section (`/one`) and of two (`/two`), and an open channel `page`.
pub fn remote_views(acme: Remote, extra: impl FnOnce(App) -> App) -> AppHandle {
    let menu = acme.clone();
    let part = |s: &str| {
        section("menu", json!({ "store": s })).with_fallback(node("Page").with_id(format!("fb{s}")))
    };
    let app = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .remote(acme)
        .section(
            "menu",
            SectionDef::new(move |ctx: Ctx, p: Store| {
                let menu = menu.clone();
                async move { menu.view(&ctx, &format!("/menu/{}", p.store)).await }
            })
            .varies([]),
        )
        .view(
            "/one",
            Route::new(move |_ctx: Ctx| async move {
                Document::new(node("Page").with_child(part("5")))
            })
            .varies([])
            .cache("max-age=60"),
        )
        .view(
            "/two",
            Route::new(move |_ctx: Ctx| async move {
                Document::new(node("Page").with_child(part("5")).with_child(part("6")))
            }),
        )
        .channel("page", |_ctx: Ctx, _params: viewdat::ChannelParams| async {
            Ok(true)
        });
    extra(app).build()
}

/// What every request of these tests has besides its catalog.
const HEADERS: [(&str, &str); 2] = [("Viewdat-Protocol", "1.0"), ("Viewdat-Locale", "en")];

pub fn get(path: &str, catalog: &str) -> http::Request<Bytes> {
    let [protocol, locale] = HEADERS;
    super::get(path, &[protocol, locale, ("Viewdat-Catalog", catalog)])
}

pub fn get_home(catalog: &str) -> http::Request<Bytes> {
    get("/home", catalog)
}

/// An event of `/home`.
pub fn post(body: Value, idempotency_key: Option<&str>) -> http::Request<Bytes> {
    let mut headers = vec![
        ("Viewdat-Catalog", "shop@5"),
        ("Content-Type", "application/json"),
    ];
    headers.extend(HEADERS);
    headers.extend(idempotency_key.map(|k| ("Viewdat-Idempotency-Key", k)));
    super::post("/home", &headers, body.to_string())
}

/// A batch the platform forwards to the host, signed with the key they share at `at`.
pub fn forwarded(body: &Value, at: SystemTime) -> http::Request<Bytes> {
    let body = body.to_string();
    let sig = sign_batch(body.as_bytes(), "k1", SECRET, at);
    forwarded_with(&sig, body)
}

pub fn forwarded_with(signature: &str, body: String) -> http::Request<Bytes> {
    let headers = [
        ("Content-Type", "application/json"),
        ("Viewdat-Signature", signature),
    ];
    super::post("/_viewdat/remote/acme/publish", &headers, body)
}

pub fn event(sid: &str) -> Value {
    json!({ "event": "acme/menu.add", "args": { "sku": "tea" }, "sectionId": sid })
}

pub async fn shown(h: &AppHandle, path: &str) -> Value {
    let res = h.handle_bytes(get(path, "shop@5")).await;
    assert_eq!(res.status(), 200, "{}", String::from_utf8_lossy(res.body()));
    json_of(&res)["root"]["children"][0].clone()
}
