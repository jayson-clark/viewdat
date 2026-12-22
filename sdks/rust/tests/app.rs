//! The HTTP contract through the framework-agnostic core (`AppHandle::handle`),
//! mirroring sdks/typescript/test/app.test.tsx.

mod support;

use bytes::Bytes;
use serde::Deserialize;
use serde_json::Value;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use support::shop::*;
use support::{HandleBytes, Lines, shop_catalog};
use viewdat::{
    App, AppHandle, BoxFuture, Ctx, DedupeStore, Dimension, Document, Error, Mode, Route,
    SectionDef, json, ops, section, server, state,
};

#[derive(Debug)]
struct User {
    id: String,
}
impl viewdat::ViewdatUser for User {
    fn id(&self) -> Option<std::borrow::Cow<'_, str>> {
        Some(std::borrow::Cow::Borrowed(&self.id))
    }
}

fn cart_total(total: u32) -> Text {
    Text::new(format!("${total}"))
        .id("cart-total")
        .variant(TextStyle::Title)
}

#[derive(Deserialize)]
struct PromoState {
    promo: String,
}

#[derive(Deserialize)]
struct LikeArgs {
    n: i64,
}

#[derive(Deserialize)]
struct RecsParams {
    #[serde(default = "two")]
    limit: i64,
}
fn two() -> i64 {
    2
}

#[derive(Deserialize)]
struct Sku {
    sku: String,
}

fn make_app(mode: Mode) -> (AppHandle, Arc<AtomicUsize>) {
    let renders = Arc::new(AtomicUsize::new(0));
    let r = renders.clone();
    let app =
        App::new(shop_catalog())
            .mode(mode)
            .logger(Lines::default())
            .base_path("/ui")
            .auth(|ctx: Ctx| async move {
                let id = ctx
                    .header("authorization")
                    .and_then(|h| h.strip_prefix("Bearer "))
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                id.map(|id| User { id }).ok_or_else(Error::unauthorized)
            })
            .view(
                "/cart",
                Route::new(move |ctx: Ctx| {
                    let r = r.clone();
                    async move {
                        r.fetch_add(1, Ordering::SeqCst);
                        let user = ctx.user::<User>()?;
                        let c = ctx.client();
                        let who = format!(
                            "{} {} {} {}",
                            user.id,
                            c.locale().unwrap_or("undefined"),
                            c.timezone().unwrap_or("undefined"),
                            c.platform().unwrap_or("undefined")
                        );
                        Ok::<_, Error>(
                            Document::new(
                                Stack::new()
                                    .id("root")
                                    .gap(Space::Md)
                                    .child(cart_total(24))
                                    .child(Text::new(who).id("who"))
                                    .child(
                                        Button::new("Apply").busy(state("applying")).on_press(
                                            server("cart.applyPromo")
                                                .send(["promo"])
                                                .pending("applying"),
                                        ),
                                    ),
                            )
                            .with_state("promo", "")
                            .with_state("applying", false)
                            .with_meta("title", "Cart"),
                        )
                    }
                })
                .version(|ctx: Ctx| async move {
                    Ok::<_, Error>(format!("cart-v1-{}", ctx.user::<User>()?.id))
                })
                .event("cart.applyPromo", |ctx: Ctx| async move {
                    let s: PromoState = ctx.state()?;
                    if s.promo.is_empty() {
                        return Err(Error::bad_request(
                            "invalid_state",
                            "invalid state: promo: too short",
                        ));
                    }
                    if s.promo == "GONE" {
                        return Err(Error::new("cart.not_found")
                            .with_status(404)
                            .with_ops(vec![viewdat::refresh().keep(Vec::<String>::new())]));
                    }
                    let mut out = viewdat::ops![
                        ops::replace(cart_total(20)),
                        ops::set_state(json!({ "promo": "" })),
                    ];
                    if s.promo == "NOOP" {
                        out.push(viewdat::back().into());
                    }
                    Ok(out)
                }),
            )
            .view(
                "/p/:slug",
                Route::new(|ctx: Ctx| async move {
                    let slug = ctx.param("slug").unwrap().to_owned();
                    if slug == "missing" {
                        return Err(Error::not_found("no such page"));
                    }
                    let inner: viewdat::Node = if ctx.client().supports(Carousel::TYPE) {
                        Carousel::new().id("c").into()
                    } else {
                        Text::new(format!("{slug}?{}", ctx.query("q").unwrap_or("null")))
                            .id("c")
                            .into()
                    };
                    Ok(Document::new(Stack::new().id("page").child(inner)))
                })
                .varies([Dimension::Locale, Dimension::Catalog])
                .cache("public, max-age=300")
                .event(
                    "page.like",
                    |ctx: Ctx, LikeArgs { n }: LikeArgs| async move {
                        vec![ops::update("c").prop(
                            "text",
                            format!(
                                "{}:{n}:{}",
                                ctx.param("slug").unwrap(),
                                ctx.idempotency_key().unwrap_or("-")
                            ),
                        )]
                    },
                ),
            )
            .view(
                "/big",
                Route::new(|_ctx: Ctx| async {
                    Document::new(Stack::new().id("big").children(
                        (0..200).map(|i| {
                            Text::new(format!("row {i} with some text")).id(format!("t{i}"))
                        }),
                    ))
                })
                .varies([Dimension::User])
                .cache("public, max-age=60"),
            )
            .view("/new", |_ctx: Ctx| async { Document::new(Carousel::new()) })
            .section(
                "recs",
                SectionDef::new(|ctx: Ctx, p: RecsParams| async move {
                    Ok::<_, Error>(Text::new(format!(
                        "recs {} for {}",
                        p.limit,
                        ctx.user::<User>()?.id
                    )))
                }),
            )
            .event("recs.dismiss", |ctx: Ctx, Sku { sku }: Sku| async move {
                viewdat::ops![
                    ops::remove(format!("{}-rec-{sku}", ctx.section_id().unwrap_or("")))
                        .if_exists()
                        .animate(true),
                    ops::replace(section("recs", json!({})).with_id("home-recs")),
                ]
            })
            .build();
    (app, renders)
}

const H: [(&str, &str); 3] = [
    ("Authorization", "Bearer u1"),
    ("Viewdat-Protocol", "1.0"),
    ("Viewdat-Catalog", "shop@15"),
];

fn request(method: &str, url: &str, headers: &[(&str, &str)], body: &str) -> http::Request<Bytes> {
    let mut b = http::Request::builder().method(method).uri(url);
    let mut all: Vec<(String, String)> = H
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    for (k, v) in headers {
        all.retain(|(x, _)| !x.eq_ignore_ascii_case(k));
        if !v.is_empty() {
            all.push((k.to_string(), v.to_string()));
        }
    }
    for (k, v) in all {
        b = b.header(k, v);
    }
    b.body(Bytes::from(body.to_owned())).unwrap()
}

async fn get(app: &AppHandle, path: &str, headers: &[(&str, &str)]) -> http::Response<Bytes> {
    app.handle_bytes(request(
        "GET",
        &format!("https://api.example.com/ui{path}"),
        headers,
        "",
    ))
    .await
}

async fn post(
    app: &AppHandle,
    path: &str,
    body: &str,
    headers: &[(&str, &str)],
) -> http::Response<Bytes> {
    let mut h = vec![("Content-Type", "application/json")];
    h.extend_from_slice(headers);
    app.handle_bytes(request(
        "POST",
        &format!("https://api.example.com/ui{path}"),
        &h,
        body,
    ))
    .await
}

fn hdr<'a>(r: &'a http::Response<Bytes>, name: &str) -> Option<&'a str> {
    r.headers().get(name).and_then(|v| v.to_str().ok())
}

fn json_of(r: &http::Response<Bytes>) -> Value {
    serde_json::from_slice(r.body())
        .unwrap_or_else(|e| panic!("{e}: {:?}", String::from_utf8_lossy(r.body())))
}

fn status_code(r: &http::Response<Bytes>) -> (u16, String) {
    (
        r.status().as_u16(),
        json_of(r)["error"]["code"]
            .as_str()
            .unwrap_or("")
            .to_owned(),
    )
}

#[tokio::test]
async fn serves_a_canonical_document_with_protocol_cache_and_etag_headers() {
    let (app, _) = make_app(Mode::Development);
    let res = get(
        &app,
        "/cart",
        &[
            ("Viewdat-Locale", "fr-CA"),
            ("Viewdat-Timezone", "America/Toronto"),
            ("Viewdat-Platform", "ios"),
        ],
    )
    .await;
    assert_eq!(res.status(), 200);
    assert_eq!(
        hdr(&res, "content-type"),
        Some("application/vnd.viewdat+json")
    );
    assert_eq!(hdr(&res, "viewdat-protocol"), Some("1.0"));
    assert_eq!(hdr(&res, "cache-control"), Some("private, no-cache"));
    assert_eq!(
        hdr(&res, "vary"),
        Some(
            "Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale, Viewdat-Timezone, Viewdat-Platform, Viewdat-Catalog"
        )
    );
    let etag = hdr(&res, "etag").unwrap();
    assert!(
        etag.len() == 24 && etag.starts_with('"') && etag.ends_with('"'),
        "{etag}"
    );
    let doc = json_of(&res);
    assert_eq!(
        (doc["viewdat"].clone(), doc["path"].clone()),
        (json!("1.0"), json!("/cart"))
    );
    assert_eq!(doc["state"], json!({ "promo": "", "applying": false }));
    assert_eq!(doc["meta"], json!({ "title": "Cart" }));
    assert_eq!(
        doc["root"]["children"][1]["props"]["text"],
        "u1 fr-CA America/Toronto ios"
    );
    assert_eq!(
        doc["root"]["children"][2]["on"]["press"],
        json!({ "do": "server", "event": "cart.applyPromo", "send": ["promo"], "pending": "applying" })
    );
}

#[tokio::test]
async fn answers_304_from_a_version_function_before_rendering() {
    let (app, renders) = make_app(Mode::Development);
    let first = get(&app, "/cart", &[]).await;
    assert_eq!(renders.load(Ordering::SeqCst), 1);
    let etag = hdr(&first, "etag").unwrap().to_owned();
    let again = get(&app, "/cart", &[("If-None-Match", &etag)]).await;
    assert_eq!(again.status(), 304);
    assert_eq!(hdr(&again, "etag"), Some(etag.as_str()));
    assert_eq!(hdr(&again, "viewdat-protocol"), Some("1.0"));
    assert!(again.body().is_empty());
    assert_eq!(renders.load(Ordering::SeqCst), 1);
    // A varying header changes the tag, so it renders again.
    let fr = get(
        &app,
        "/cart",
        &[("If-None-Match", &etag), ("Viewdat-Locale", "fr")],
    )
    .await;
    assert_eq!(fr.status(), 200);
    assert_eq!(renders.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn answers_304_from_the_content_hash_without_a_version_function() {
    let (app, _) = make_app(Mode::Development);
    let first = get(&app, "/p/shoes?q=red", &[]).await;
    let etag = hdr(&first, "etag").unwrap().to_owned();
    assert_eq!(
        get(
            &app,
            "/p/shoes?q=red",
            &[("If-None-Match", &format!("W/{etag}, \"other\""))]
        )
        .await
        .status(),
        304
    );
    assert_eq!(
        get(&app, "/p/shoes?q=blue", &[("If-None-Match", &etag)])
            .await
            .status(),
        200
    );
}

#[tokio::test]
async fn derives_vary_and_cache_control_from_varies() {
    let (app, _) = make_app(Mode::Development);
    let page = get(&app, "/p/shoes", &[]).await;
    assert_eq!(
        hdr(&page, "vary"),
        Some("Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale, Viewdat-Catalog")
    );
    assert_eq!(hdr(&page, "cache-control"), Some("public, max-age=300"));
    let big = get(&app, "/big", &[]).await;
    assert_eq!(hdr(&big, "cache-control"), Some("private, max-age=60"));
}

#[tokio::test]
async fn routes_path_params_the_query_string_and_catalog_branching() {
    let (app, _) = make_app(Mode::Development);
    let doc = json_of(&get(&app, "/p/shoes?q=red", &[("Viewdat-Catalog", "shop@14")]).await);
    assert_eq!(doc["path"], "/p/shoes?q=red");
    assert_eq!(
        doc["root"]["children"][0],
        json!({ "type": "Text", "id": "c", "props": { "text": "shoes?red" } })
    );
    let newer = json_of(&get(&app, "/p/shoes", &[]).await);
    assert_eq!(newer["root"]["children"][0]["type"], "Carousel");
}

#[cfg(feature = "compression")]
#[tokio::test]
async fn compresses_responses_over_1_kib_with_brotli_or_gzip() {
    use std::io::Read;
    let (app, _) = make_app(Mode::Development);
    let plain = get(&app, "/big", &[]).await;
    let text = String::from_utf8(plain.body().to_vec()).unwrap();
    assert!(text.len() > 1024);
    assert_eq!(hdr(&plain, "content-encoding"), None);

    let br = get(&app, "/big", &[("Accept-Encoding", "gzip, br")]).await;
    assert_eq!(hdr(&br, "content-encoding"), Some("br"));
    assert!(br.body().len() < text.len() / 4);
    let mut out = String::new();
    brotli::Decompressor::new(&br.body()[..], 4096)
        .read_to_string(&mut out)
        .unwrap();
    assert_eq!(out, text);

    let gz = get(&app, "/big", &[("Accept-Encoding", "br;q=0, gzip")]).await;
    assert_eq!(hdr(&gz, "content-encoding"), Some("gzip"));
    let mut out = String::new();
    flate2::read::GzDecoder::new(&gz.body()[..])
        .read_to_string(&mut out)
        .unwrap();
    assert_eq!(out, text);

    let small = get(&app, "/p/shoes", &[("Accept-Encoding", "br")]).await;
    assert_eq!(hdr(&small, "content-encoding"), None);
}

/// gzip below `BROTLI_MIN_BYTES` (4 KiB) when the client takes it, brotli from there up.
#[cfg(feature = "compression")]
#[tokio::test]
async fn picks_gzip_for_small_bodies_and_brotli_for_large_ones() {
    use viewdat::__private::{BROTLI_MIN_BYTES, COMPRESS_THRESHOLD};
    let app = App::new(shop_catalog())
        .base_path("/ui")
        .view("/sized", |ctx: Ctx| async move {
            let n: usize = ctx.query("n").unwrap().parse().unwrap();
            Document::new(Text::new("x".repeat(n)).id("t"))
        })
        .build();
    let load = |n: usize, ae: &'static str| {
        let app = app.clone();
        async move {
            let res = get(&app, &format!("/sized?n={n}"), &[("Accept-Encoding", ae)]).await;
            let plain = get(&app, &format!("/sized?n={n}"), &[]).await;
            (
                hdr(&res, "content-encoding").map(str::to_owned),
                plain.body().len(),
            )
        }
    };
    let (enc, len) = load(3000, "br, gzip").await;
    assert!(len > COMPRESS_THRESHOLD && len < BROTLI_MIN_BYTES, "{len}");
    assert_eq!(enc.as_deref(), Some("gzip"));
    assert_eq!(load(3000, "br").await.0.as_deref(), Some("br"));
    assert_eq!(load(3000, "gzip;q=0, br").await.0.as_deref(), Some("br"));
    let (enc, len) = load(5000, "br, gzip").await;
    assert!(len >= BROTLI_MIN_BYTES, "{len}");
    assert_eq!(enc.as_deref(), Some("br"));
    assert_eq!(load(5000, "gzip").await.0.as_deref(), Some("gzip"));
    assert_eq!(load(500, "br, gzip").await.0, None);
}

#[test]
fn chooses_encodings_by_size() {
    use viewdat::__private::pick_encoding_for as pick;
    let gz_or_br = if cfg!(feature = "compression") {
        (Some("gzip"), Some("br"))
    } else {
        (None, None)
    };
    assert_eq!(pick(Some("br, gzip"), 1024), None);
    assert_eq!(pick(Some("br, gzip"), 1025), gz_or_br.0);
    assert_eq!(pick(Some("br, gzip"), 4095), gz_or_br.0);
    assert_eq!(pick(Some("br, gzip"), 4096), gz_or_br.1);
    assert_eq!(pick(Some("BR"), 3000), gz_or_br.1);
    assert_eq!(pick(Some("*"), 3000), gz_or_br.0);
    assert_eq!(pick(Some("*;q=0, br"), 3000), gz_or_br.1);
    assert_eq!(pick(Some("identity"), 9000), None);
    assert_eq!(pick(None, 9000), None);
}

#[tokio::test]
async fn maps_failures_to_statuses_and_error_envelopes() {
    let (app, _) = make_app(Mode::Development);
    let cases = [
        (get(&app, "/nope", &[]).await, 404, "not_found"),
        (get(&app, "/p/missing", &[]).await, 404, "not_found"),
        (
            app.handle_bytes(request(
                "GET",
                "https://api.example.com/other/cart",
                &[],
                "",
            ))
            .await,
            404,
            "not_found",
        ),
        (
            get(&app, "/cart", &[("Authorization", "")]).await,
            401,
            "unauthorized",
        ),
        (
            get(&app, "/cart", &[("Viewdat-Protocol", "2.0")]).await,
            426,
            "protocol_unsupported",
        ),
        (
            get(&app, "/cart", &[("Viewdat-Catalog", "blog@3")]).await,
            400,
            "catalog_mismatch",
        ),
        (
            get(&app, "/cart", &[("Viewdat-Catalog", "shop")]).await,
            400,
            "invalid_request",
        ),
        (
            get(&app, "/new", &[("Viewdat-Catalog", "shop@3")]).await,
            500,
            "catalog_incompatible",
        ),
        (
            app.handle_bytes(request("PUT", "https://api.example.com/ui/cart", &[], ""))
                .await,
            405,
            "method_not_allowed",
        ),
    ];
    for (res, status, code) in cases {
        assert_eq!(status_code(&res), (status, code.to_owned()));
    }
}

#[tokio::test]
async fn strips_in_production_and_answers_426_when_even_the_root_is_too_new() {
    let (app, _) = make_app(Mode::Production);
    let r = get(&app, "/new", &[("Viewdat-Catalog", "shop@3")]).await;
    assert_eq!(status_code(&r), (426, "upgrade_required".into()));
}

#[tokio::test]
async fn head_answers_headers_without_a_body() {
    let (app, _) = make_app(Mode::Development);
    let r = app
        .handle_bytes(request(
            "HEAD",
            "https://api.example.com/ui/p/shoes",
            &[],
            "",
        ))
        .await;
    assert_eq!(r.status(), 200);
    assert!(hdr(&r, "etag").is_some());
    assert!(r.body().is_empty());
}

// ── Events ──────────────────────────────────────────────────────────────────

#[tokio::test]
async fn posts_an_event_and_returns_encoded_ops() {
    let (app, _) = make_app(Mode::Development);
    let res = post(
        &app,
        "/cart",
        r#"{"event":"cart.applyPromo","state":{"promo":"SAVE10"}}"#,
        &[],
    )
    .await;
    assert_eq!(res.status(), 200);
    assert_eq!(hdr(&res, "cache-control"), Some("no-store"));
    assert_eq!(
        json_of(&res),
        json!({ "ops": [
            { "op": "replace", "id": "cart-total", "node": { "type": "Text", "id": "cart-total", "props": { "variant": "title", "text": "$20" } } },
            { "op": "setState", "values": { "promo": "" } }
        ] })
    );
}

#[tokio::test]
async fn routes_by_path_pattern_exposes_the_event_id_and_validates_args() {
    let (app, _) = make_app(Mode::Development);
    let ok = post(
        &app,
        "/p/shoes",
        r#"{"event":"page.like","args":{"n":3}}"#,
        &[("Viewdat-Idempotency-Key", "e-1")],
    )
    .await;
    assert_eq!(
        json_of(&ok)["ops"],
        json!([{ "op": "update", "id": "c", "props": { "text": "shoes:3:e-1" } }])
    );
    let bad = post(
        &app,
        "/p/shoes",
        r#"{"event":"page.like","args":{"n":"x"}}"#,
        &[],
    )
    .await;
    assert_eq!(bad.status(), 400);
    let err = json_of(&bad)["error"].clone();
    assert_eq!(err["code"], "invalid_args");
    assert!(err["message"].as_str().unwrap().contains("n:"), "{err}");
    let bad_state = post(
        &app,
        "/cart",
        r#"{"event":"cart.applyPromo","state":{"promo":""}}"#,
        &[],
    )
    .await;
    assert_eq!(status_code(&bad_state), (400, "invalid_state".into()));
}

#[tokio::test]
async fn falls_back_to_global_events_with_section_id_and_section_expansion() {
    let (app, _) = make_app(Mode::Development);
    let res = post(
        &app,
        "/anywhere/at/all",
        r#"{"event":"recs.dismiss","args":{"sku":"A"},"sectionId":"home-recs"}"#,
        &[],
    )
    .await;
    assert_eq!(
        json_of(&res)["ops"],
        json!([
            { "op": "remove", "id": "home-recs-rec-A", "animate": true, "ifExists": true },
            { "op": "replace", "id": "home-recs", "node": { "type": "Text", "id": "home-recs", "props": { "text": "recs 2 for u1" } } }
        ])
    );
}

#[tokio::test]
async fn rejects_bad_requests() {
    let (app, _) = make_app(Mode::Development);
    let huge = format!(
        r#"{{"event":"cart.applyPromo","state":{{"promo":"{}"}}}}"#,
        "x".repeat(2 * 1024 * 1024)
    );
    let cases = [
        (
            post(&app, "/cart", r#"{"event":"cart.nope"}"#, &[]).await,
            400,
            "unknown_event",
        ),
        (
            post(
                &app,
                "/p/x",
                r#"{"event":"cart.applyPromo","state":{"promo":"x"}}"#,
                &[],
            )
            .await,
            400,
            "unknown_event",
        ),
        (
            post(&app, "/cart", "{not json", &[]).await,
            400,
            "invalid_request",
        ),
        (
            post(&app, "/cart", r#"{"args":{}}"#, &[]).await,
            400,
            "invalid_request",
        ),
        (
            post(
                &app,
                "/cart",
                r#"{"event":"cart.applyPromo"}"#,
                &[("Viewdat-Protocol", "")],
            )
            .await,
            400,
            "missing_protocol",
        ),
        (
            post(
                &app,
                "/cart",
                r#"{"event":"cart.applyPromo"}"#,
                &[("Content-Type", "text/plain")],
            )
            .await,
            415,
            "unsupported_media_type",
        ),
        (
            post(&app, "/cart", &huge, &[]).await,
            413,
            "payload_too_large",
        ),
        (
            post(
                &app,
                "/cart",
                r#"{"event":"cart.applyPromo"}"#,
                &[("Viewdat-Protocol", "0.9")],
            )
            .await,
            426,
            "protocol_unsupported",
        ),
    ];
    for (res, status, code) in cases {
        assert_eq!(status_code(&res), (status, code.to_owned()));
    }
}

#[tokio::test]
async fn sends_a_handlers_error_with_its_status_and_encoded_ops() {
    let (app, _) = make_app(Mode::Development);
    let res = post(
        &app,
        "/cart",
        r#"{"event":"cart.applyPromo","state":{"promo":"GONE"}}"#,
        &[],
    )
    .await;
    assert_eq!(res.status(), 404);
    assert_eq!(
        json_of(&res),
        json!({ "error": { "code": "cart.not_found", "message": "cart.not_found" }, "ops": [{ "op": "run", "action": { "do": "refresh" } }] })
    );
}

#[tokio::test]
async fn a_view_that_returns_none_is_empty_and_one_that_isnt_there_is_an_error() {
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .view("/none", |_ctx: Ctx| async { None::<Document> })
        .view("/empty", |_ctx: Ctx| async { Document::empty() })
        .view("/gone", |_ctx: Ctx| async {
            Err::<Option<Document>, _>(Error::not_found("no such page"))
        })
        .base_path("/ui")
        .build();
    let (none, empty) = (
        get(&app, "/none", &[]).await,
        get(&app, "/empty", &[]).await,
    );
    assert_eq!(
        (none.status(), none.body().len()),
        (http::StatusCode::NO_CONTENT, 0)
    );
    assert_eq!(none.headers(), empty.headers());
    let gone = get(&app, "/gone", &[]).await;
    assert_eq!(status_code(&gone), (404, "not_found".into()));
}

#[tokio::test]
async fn hides_internal_error_messages_in_production_and_answers_panics_with_500() {
    let app = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(Lines::default())
        .view(
            "/x",
            Route::new(|_ctx: Ctx| async { None::<Document> })
                .event("x.boom", |_ctx: Ctx| async {
                    Err::<Vec<viewdat::Op>, _>(Error::from(std::io::Error::other(
                        "db password is hunter2",
                    )))
                })
                .event("x.panic", |_ctx: Ctx| async {
                    if true {
                        panic!("kaboom");
                    }
                    Vec::<viewdat::Op>::new()
                }),
        )
        .build();
    let direct = app
        .handle_bytes(request(
            "POST",
            "https://api.example.com/x",
            &[("Content-Type", "application/json")],
            r#"{"event":"x.boom"}"#,
        ))
        .await;
    assert_eq!(direct.status(), 500);
    assert_eq!(json_of(&direct), json!({ "error": { "code": "internal" } }));
    let p = app
        .handle_bytes(request(
            "POST",
            "https://api.example.com/x",
            &[("Content-Type", "application/json")],
            r#"{"event":"x.panic"}"#,
        ))
        .await;
    assert_eq!(json_of(&p), json!({ "error": { "code": "internal" } }));
}

struct MemoryDedupe(Mutex<std::collections::HashMap<String, String>>);

impl DedupeStore for MemoryDedupe {
    fn get<'a>(&'a self, idempotency_key: &'a str, _ctx: &'a Ctx) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move { self.0.lock().unwrap().get(idempotency_key).cloned() })
    }
    fn set<'a>(
        &'a self,
        idempotency_key: &'a str,
        _ctx: &'a Ctx,
        body: &'a str,
    ) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.0
                .lock()
                .unwrap()
                .insert(idempotency_key.to_owned(), body.to_owned());
        })
    }
}

#[tokio::test]
async fn deduplicates_retried_events_through_the_dedupe_hook() {
    let calls = Arc::new(AtomicUsize::new(0));
    let c = calls.clone();
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .dedupe(MemoryDedupe(Mutex::default()))
        .view(
            "/x",
            Route::new(|_ctx: Ctx| async { None::<Document> }).event("x.inc", move |_ctx: Ctx| {
                let c = c.clone();
                async move {
                    let n = c.fetch_add(1, Ordering::SeqCst) + 1;
                    vec![ops::set_state(json!({ "n": n }))]
                }
            }),
        )
        .build();
    let send = || {
        app.handle_bytes(request(
            "POST",
            "https://h/x",
            &[
                ("Content-Type", "application/json"),
                ("Viewdat-Idempotency-Key", "abc"),
            ],
            r#"{"event":"x.inc"}"#,
        ))
    };
    assert_eq!(
        json_of(&send().await),
        json!({ "ops": [{ "op": "setState", "values": { "n": 1 } }] })
    );
    assert_eq!(
        json_of(&send().await),
        json!({ "ops": [{ "op": "setState", "values": { "n": 1 } }] })
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_section_that_renders_itself_fails_at_the_depth_limit() {
    let renders = Arc::new(AtomicUsize::new(0));
    let n = renders.clone();
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .section(
            "loop",
            viewdat::SectionDef::new(move |ctx: Ctx| {
                n.fetch_add(1, Ordering::SeqCst);
                async move { ctx.section("loop", ()).await?.ok_or(Error::new("none")) }
            }),
        )
        .event("x.go", |ctx: Ctx| async move {
            let node = ctx.section("loop", ()).await?.ok_or(Error::new("none"))?;
            Ok::<_, Error>(vec![ops::replace(node)])
        })
        .build();
    let res = app
        .handle_bytes(request(
            "POST",
            "https://h/x",
            &[("Content-Type", "application/json")],
            r#"{"event":"x.go"}"#,
        ))
        .await;
    assert_eq!(res.status(), 500);
    assert_eq!(renders.load(Ordering::SeqCst), 8);
}

#[tokio::test]
async fn an_event_outlives_the_request_that_sent_it() {
    let calls = Arc::new(AtomicUsize::new(0));
    let c = calls.clone();
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .event("x.pay", move |_ctx: Ctx| {
            let c = c.clone();
            async move {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                c.fetch_add(1, Ordering::SeqCst);
                vec![ops::set_state(json!({}))]
            }
        })
        .build();
    let req = request(
        "POST",
        "https://h/x",
        &[("Content-Type", "application/json")],
        r#"{"event":"x.pay"}"#,
    );
    // The client disconnects: the server drops the request.
    let cut = tokio::time::timeout(std::time::Duration::from_millis(10), app.handle_bytes(req));
    assert!(cut.await.is_err());
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

// ── Registration ────────────────────────────────────────────────────────────

#[test]
fn rejects_duplicate_and_non_namespaced_global_events_at_startup() {
    fn panics(f: impl FnOnce() -> AppHandle + std::panic::UnwindSafe) -> String {
        let e = std::panic::catch_unwind(f).expect_err("expected a panic");
        e.downcast_ref::<String>()
            .cloned()
            .or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string()))
            .unwrap()
    }
    let none = |_ctx: Ctx| async { Vec::<viewdat::Op>::new() };
    let text = |_ctx: Ctx| async { Ok::<_, Error>(Text::new("")) };
    let blank = |_c: Ctx| async { None::<Document> };
    assert!(
        panics(move || App::new(shop_catalog())
            .event("a.b", none)
            .event("a.b", none)
            .build())
        .contains("registered twice")
    );
    assert!(
        panics(move || App::new(shop_catalog()).event("plain", none).build())
            .contains("namespaced")
    );
    assert!(
        panics(move || App::new(shop_catalog())
            .view(
                "/x",
                Route::new(blank).event("x.y", none).event("x.y", none)
            )
            .build())
        .contains("registered twice")
    );
    assert!(
        panics(move || App::new(shop_catalog())
            .section("Bad-Name", SectionDef::new(text))
            .build())
        .contains("camelCase")
    );
    assert!(
        panics(move || App::new(shop_catalog())
            .view("/a", blank)
            .view("/a", blank)
            .build())
        .contains("registered twice")
    );
}

// ── Test helpers ────────────────────────────────────────────────────────────

#[tokio::test]
async fn renders_views_and_invokes_events_without_http() {
    let (app, _) = make_app(Mode::Development);
    let res = app
        .test()
        .view("/cart")
        .user(User { id: "u9".into() })
        .catalog(12)
        .platform("ios")
        .locale("en-GB")
        .await
        .unwrap();
    assert_eq!(res.find("cart-total").unwrap()["props"]["text"], "$24");
    assert_eq!(
        res.find("who").unwrap()["props"]["text"],
        "u9 en-GB undefined ios"
    );
    assert!(res.find("nope").is_none());

    let batch = app
        .test()
        .event("/cart", "cart.applyPromo")
        .state(json!({ "promo": "NOOP" }))
        .user(User { id: "u9".into() })
        .await
        .unwrap();
    assert!(batch.contains(&json!({ "op": "setState", "values": { "promo": "" } })));
    assert_eq!(
        batch.last(),
        Some(&json!({ "op": "run", "action": { "do": "back" } }))
    );

    let dismiss = app
        .test()
        .event("/home", "recs.dismiss")
        .args(json!({ "sku": "B" }))
        .section_id("r")
        .user(User { id: "u9".into() })
        .await
        .unwrap();
    assert_eq!(
        dismiss[0],
        json!({ "op": "remove", "id": "r-rec-B", "animate": true, "ifExists": true })
    );
    let e = app
        .test()
        .event("/cart", "cart.applyPromo")
        .state(json!({}))
        .user(User { id: "u9".into() })
        .await
        .unwrap_err();
    assert_eq!((e.code(), e.status()), ("invalid_state", 400));
}

#[tokio::test]
async fn validates_output_fully_even_when_the_app_runs_in_production() {
    let lines = Lines::default();
    let app = App::new(shop_catalog())
        .mode(Mode::Production)
        .logger(lines.clone())
        .view("/bad", |_ctx: Ctx| async {
            Document::new(viewdat::node("Badge").with_prop("count", "three"))
        })
        .build();
    let _ = app.test().view("/bad").await.unwrap();
    assert!(lines.joined().contains("Badge.count"), "{}", lines.joined());
}

/// A view with a version function, behind optional auth.
fn versioned_app(varies: Option<Vec<Dimension>>, auth: bool) -> (AppHandle, Arc<AtomicUsize>) {
    let renders = Arc::new(AtomicUsize::new(0));
    let r = renders.clone();
    let mut def = Route::new(move |_ctx: Ctx| {
        let r = r.clone();
        async move {
            r.fetch_add(1, Ordering::SeqCst);
            Document::new(Text::new("hi").id("t"))
        }
    })
    .version(|_ctx: Ctx| async { Ok::<_, Error>("v1".to_owned()) });
    if let Some(v) = varies {
        def = def.varies(v);
    }
    let mut app = App::new(shop_catalog())
        .mode(Mode::Development)
        .logger(Lines::default())
        .base_path("/ui")
        .view("/v", def);
    if auth {
        // Anonymous requests (no Authorization header) have no user.
        app = app.auth(|ctx: Ctx| async move {
            ctx.header("authorization")
                .and_then(|h| h.strip_prefix("Bearer "))
                .map(|id| User { id: id.to_owned() })
                .ok_or_else(Error::unauthorized)
        });
    }
    (app.build(), renders)
}

#[tokio::test]
async fn version_etags_include_the_user_unless_varies_excludes_it() {
    let alice = [("Authorization", "Bearer alice")];
    let bob = [("Authorization", "Bearer bob")];

    // Default varies (everything, including user): per-user tags, 304 only for the same user.
    let (app, renders) = versioned_app(None, true);
    let a = get(&app, "/v", &alice).await;
    let b = get(&app, "/v", &bob).await;
    let ta = hdr(&a, "etag").unwrap().to_owned();
    assert_ne!(ta, hdr(&b, "etag").unwrap());
    let again = get(
        &app,
        "/v",
        &[("Authorization", "Bearer alice"), ("If-None-Match", &ta)],
    )
    .await;
    assert_eq!(again.status().as_u16(), 304);
    let cross = get(
        &app,
        "/v",
        &[("Authorization", "Bearer bob"), ("If-None-Match", &ta)],
    )
    .await;
    assert_eq!(cross.status().as_u16(), 200);
    // The 304 skipped the render.
    assert_eq!(renders.load(Ordering::SeqCst), 3);

    // `varies` without user: the same tag for everyone.
    let (app, _) = versioned_app(Some(vec![Dimension::Locale]), true);
    let a = get(&app, "/v", &alice).await;
    let b = get(&app, "/v", &bob).await;
    assert_eq!(hdr(&a, "etag"), hdr(&b, "etag"));

    // No user at all (no auth hook): nothing is mixed in; the tag is stable and 304s work.
    let (anon_app, renders) = versioned_app(None, false);
    let first = get(&anon_app, "/v", &[]).await;
    let tag = hdr(&first, "etag").unwrap().to_owned();
    let again = get(&anon_app, "/v", &[("If-None-Match", &tag)]).await;
    assert_eq!(again.status().as_u16(), 304);
    assert_eq!(renders.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn not_modified_responses_carry_the_localized_vary() {
    let (app, _) = versioned_app(Some(vec![Dimension::Locale]), true);
    let h = [("Authorization", "Bearer alice")];
    let first = get(&app, "/v", &h).await;
    let tag = hdr(&first, "etag").unwrap().to_owned();
    let again = get(
        &app,
        "/v",
        &[("Authorization", "Bearer alice"), ("If-None-Match", &tag)],
    )
    .await;
    assert_eq!(again.status().as_u16(), 304);
    assert_eq!(
        hdr(&again, "vary"),
        Some("Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale")
    );
}

#[tokio::test]
async fn ctx_user_of_another_type_is_a_500_naming_both_types() {
    let app = App::new(shop_catalog())
        .auth(|_ctx: Ctx| async move { Ok::<_, Error>(User { id: "u1".into() }) })
        .view("/wrong", |ctx: Ctx| async move {
            ctx.user::<String>()?;
            Ok::<_, Error>(Document::new(Text::new("x")))
        })
        .view("/right", |ctx: Ctx| async move {
            let id = ctx.user::<User>()?.id.clone();
            Ok::<_, Error>(Document::new(Text::new(id)))
        })
        .build();
    let e = app
        .test()
        .view("/wrong")
        .user(User { id: "u1".into() })
        .await
        .unwrap_err();
    assert_eq!((e.code(), e.status()), ("internal", 500));
    let (want, got) = (
        std::any::type_name::<String>(),
        std::any::type_name::<User>(),
    );
    assert!(
        e.message().contains(want) && e.message().contains(got),
        "{}",
        e.message()
    );
    app.test()
        .view("/right")
        .user(User { id: "u1".into() })
        .await
        .unwrap();
}

#[tokio::test]
async fn ctx_user_without_a_user_is_a_401() {
    let app = App::new(shop_catalog())
        .view("/who", |ctx: Ctx| async move {
            ctx.user::<User>()?;
            Ok::<_, Error>(Document::new(Text::new("x")))
        })
        .build();
    let e = app.test().view("/who").await.unwrap_err();
    assert_eq!((e.code(), e.status()), ("unauthorized", 401));
}

#[tokio::test]
async fn ctx_query_and_path_borrow_the_parsed_request() {
    let app = App::new(shop_catalog())
        .view("/q", |ctx: Ctx| async move {
            let text = format!(
                "{} {} {:?} {}",
                ctx.path(),
                ctx.query("a").unwrap_or("-"),
                ctx.query("b"),
                ctx.query_pairs().len()
            );
            Ok::<_, Error>(Document::new(Text::new(text).id("out")))
        })
        .build();
    let res = app.test().view("/q?a=x%20y&a=z&c").await.unwrap();
    assert_eq!(
        res.find("out").unwrap()["props"]["text"],
        "/q?a=x%20y&a=z&c x y None 3"
    );
}

/// P7: a retry that arrives while the first attempt is still running waits for it and gets its result.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_retries_with_one_event_id_run_the_handler_once() {
    let calls = Arc::new(AtomicUsize::new(0));
    let c = calls.clone();
    let app = App::new(shop_catalog())
        .logger(Lines::default())
        .dedupe(MemoryDedupe(Mutex::default()))
        .view(
            "/x",
            Route::new(|_ctx: Ctx| async { None::<Document> }).event("x.slow", move |_ctx: Ctx| {
                let c = c.clone();
                async move {
                    let n = c.fetch_add(1, Ordering::SeqCst) + 1;
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    vec![ops::set_state(json!({ "n": n }))]
                }
            }),
        )
        .build();
    let send = || {
        app.handle_bytes(request(
            "POST",
            "https://h/x",
            &[
                ("Content-Type", "application/json"),
                ("Viewdat-Idempotency-Key", "same"),
            ],
            r#"{"event":"x.slow"}"#,
        ))
    };
    let (a, b, c3) = tokio::join!(send(), send(), send());
    let want = json!({ "ops": [{ "op": "setState", "values": { "n": 1 } }] });
    assert_eq!(
        (json_of(&a), json_of(&b), json_of(&c3)),
        (want.clone(), want.clone(), want)
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn cookies_sent_in_several_headers_are_read_as_one() {
    let app = App::new(shop_catalog())
        .base_path("/ui")
        .view("/c", |ctx: Ctx| async move {
            Document::new(Text::new(ctx.header("cookie").unwrap_or("none")).id("t"))
        })
        .build();
    let mut req = request(
        "GET",
        "https://api.example.com/ui/c",
        &[("Cookie", "a=1")],
        "",
    );
    req.headers_mut().append("cookie", "sid=2".parse().unwrap());
    let res = app.handle_bytes(req).await;
    assert!(String::from_utf8_lossy(res.body()).contains("a=1; sid=2"));
}
