//! The `http` conformance fixtures' app (spec/conformance/README.md).

use super::{Lines, repo};
use serde::Deserialize;
use serde_json::Value;
use viewdat::{
    App, AppHandle, Args, Catalog, Cors, Ctx, Dimension, Document, Error, JsonSchema, Mode, Node,
    Op, Route, SectionDef, SectionParams, sealed,
};

#[derive(Debug, Deserialize, JsonSchema)]
#[allow(dead_code)]
struct Item {
    #[schemars(regex(pattern = r"^[A-Z]+$"))]
    sku: String,
    #[schemars(range(min = 1))]
    qty: u32,
    #[schemars(length(max = 10))]
    note: Option<String>,
}

/// The `Limit` shape: a required integer `limit` from 1 to 24 (a section's `params`).
#[derive(Debug, Deserialize, JsonSchema)]
#[allow(dead_code)]
struct Limit {
    #[schemars(range(min = 1, max = 24))]
    limit: u32,
}

fn catalog(v: &Value) -> Catalog {
    match v {
        Value::String(name) => {
            Catalog::from_file(repo().join(format!("spec/conformance/catalogs/{name}.json")))
                .unwrap()
        }
        inline => Catalog::from_value(inline.clone()).unwrap(),
    }
}

/// A stub's `render` / `result` as the handler's outcome.
fn outcome(r: &Value) -> Result<Value, Error> {
    if let Some(t) = r.get("throw").and_then(Value::as_str) {
        return Err(std::io::Error::other(t.to_owned()).into());
    }
    if let Some(e) = r.get("error") {
        let mut err = Error::new(e["code"].as_str().unwrap())
            .with_status(e["status"].as_u64().unwrap_or(500) as u16);
        if let Some(m) = e["message"].as_str() {
            err = err.with_message(m);
        }
        if let Some(ops) = e["ops"].as_array() {
            err = err.with_ops(
                ops.iter()
                    .map(|o| Op::from_json(o).unwrap())
                    .collect::<Vec<_>>(),
            );
        }
        return Err(err);
    }
    Ok(r.clone())
}

fn ops_of(r: &Value) -> Result<Vec<Op>, Error> {
    let v = outcome(r)?;
    Ok(v["ops"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| Op::from_json(o).unwrap())
        .collect())
}

fn variant(s: &str) -> Dimension {
    match s {
        "locale" => Dimension::Locale,
        "timezone" => Dimension::Timezone,
        "platform" => Dimension::Platform,
        "catalog" => Dimension::Catalog,
        "user" => Dimension::User,
        other => panic!("unknown variant {other}"),
    }
}

/// What a stub render reads from the context (the fixtures' `reads`), so development mode can check it against `varies`.
fn read_dimensions(ctx: &Ctx, reads: &[Dimension]) {
    for v in reads {
        match v {
            Dimension::Locale => drop(ctx.client().locale()),
            Dimension::Timezone => drop(ctx.client().timezone()),
            Dimension::Platform => drop(ctx.client().platform()),
            Dimension::Catalog => drop(ctx.client().catalog_version()),
            Dimension::User => drop(ctx.user_opt::<Value>()),
            _ => {}
        }
    }
}

fn reads_of(v: &Value) -> Vec<Dimension> {
    v["reads"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|x| variant(x.as_str().unwrap()))
        .collect()
}

/// The `http` fixtures' app, not yet built.
fn app(fx: &Value) -> App {
    let mode = match fx["mode"].as_str() {
        Some("development") => Mode::Development,
        _ => Mode::Production,
    };
    let mut app = App::new(catalog(&fx["catalog"]))
        .mode(mode)
        .logger(Lines::default());
    if let Some(n) = fx["maxBodyBytes"].as_u64() {
        app = app.max_body_bytes(n as usize);
    }
    if let Some(b) = fx["basePath"].as_str() {
        app = app.base_path(b);
    }
    if let Some(keys) = fx["sealKeys"].as_array() {
        app = app.seal_keys(
            keys.iter()
                .map(|k| (k["kid"].as_str().unwrap(), k["secret"].as_str().unwrap())),
        );
    }
    if let Some(c) = fx.get("cors") {
        let strs = |k: &str| -> Vec<String> {
            c[k].as_array()
                .into_iter()
                .flatten()
                .map(|s| s.as_str().unwrap().to_owned())
                .collect()
        };
        app = app.cors(
            Cors::new(strs("origins"))
                .credentials(c["credentials"].as_bool().unwrap_or(false))
                .headers(strs("headers")),
        );
    }
    if let Some(e) = fx.get("sectionsEndpoint") {
        let allow = e["authorize"] == "allow";
        app = app.authorize_preview(move |_ctx: Ctx| async move { allow });
    }
    if let Some(themes) = fx.get("themes").cloned() {
        app = app.themes(move |_ctx: Ctx, id: String| {
            let t = themes.get(&id).cloned();
            async move {
                let Some(t) = t else {
                    return Ok(None);
                };
                outcome(&t).map(|v| Some(v["theme"].clone()))
            }
        });
    }
    if fx["auth"] == "idless" {
        // A user without an identity: a configuration error where an identity is needed (protocol §14).
        app = app.auth(|_ctx: Ctx| async move { Ok(serde_json::json!({ "name": "x" })) });
    } else if fx["auth"].as_bool() == Some(true) {
        // A claims-like user: its identity is `id`.
        app = app.auth(|ctx: Ctx| async move {
            match ctx
                .header("authorization")
                .and_then(|h| h.strip_prefix("Bearer "))
            {
                Some(id) => Ok(serde_json::json!({ "id": id })),
                None => Err(Error::unauthorized().with_message("sign in")),
            }
        });
    }
    for (name, s) in fx["sections"].as_object().into_iter().flatten() {
        let output = s.get("output").map(|o| Node::from_json(o).unwrap());
        let failing = s.get("error").is_some();
        let reads = reads_of(s);
        let render = move |ctx: &Ctx| {
            read_dimensions(ctx, &reads);
            let output = output.clone();
            async move {
                if failing {
                    return Err(Error::new("stub").with_message("stub section failed"));
                }
                Ok(output.unwrap())
            }
        };
        // `params: "Limit"`: validated strictly against that shape; its manifest schema comes from the same type.
        let mut def = match s["params"].as_str() {
            Some("Limit") => {
                SectionDef::new(move |ctx: Ctx, _p: SectionParams<Limit>| render(&ctx))
            }
            Some(other) => panic!("unknown params shape {other}"),
            None => SectionDef::new(move |ctx: Ctx| render(&ctx)),
        };
        if let Some(m) = s.get("meta") {
            def = def.meta(m.clone());
        }
        if let Some(v) = s["varies"].as_array() {
            def = def.varies(v.iter().map(|x| variant(x.as_str().unwrap())));
        }
        app = app.section(name, def);
    }
    // Events belong to the view at their path; a path with no view gets a stub that answers 404.
    let mut views: std::collections::BTreeMap<String, Route> = Default::default();
    for (path, s) in fx["views"].as_object().into_iter().flatten() {
        let render = s["render"].clone();
        let reads = reads_of(s);
        let echo = s["echoParams"] == true;
        let mut def = Route::new(move |ctx: Ctx| {
            read_dimensions(&ctx, &reads);
            let mut render = render.clone();
            if echo {
                let mut params: Vec<_> = ctx.params().map(|(k, v)| format!("{k}={v}")).collect();
                params.sort();
                render["document"]["root"]["props"]["text"] = Value::from(params.join("&"));
            }
            async move {
                let v = outcome(&render)?;
                Ok::<_, Error>(if v["empty"] == true {
                    Document::empty()
                } else {
                    Document::from_json(&v["document"]).unwrap()
                })
            }
        });
        if let Some(v) = s["varies"].as_array() {
            def = def.varies(v.iter().map(|x| variant(x.as_str().unwrap())));
        }
        if let Some(c) = s["cache"].as_str() {
            def = def.cache(c);
        }
        if let Some(v) = s["version"].as_str() {
            let v = v.to_owned();
            def = def.version(move |_ctx: Ctx| {
                let v = v.clone();
                async move { v }
            });
        }
        views.insert(path.clone(), def);
    }
    for e in fx["events"].as_array().into_iter().flatten() {
        let result = e["result"].clone();
        let name = e["name"].as_str().unwrap();
        let is_sealed = e["sealed"].as_bool() == Some(true);
        let Some(path) = e["path"].as_str() else {
            app = if e["args"].as_str() == Some("Item") {
                register_global_item(app, name, result, is_sealed)
            } else {
                register_global(app, name, result, is_sealed)
            };
            continue;
        };
        let def = views.remove(path).unwrap_or_else(|| {
            Route::new(|_ctx: Ctx| async { Ok::<Option<Document>, Error>(None) })
        });
        let def = if e["args"].as_str() == Some("Item") {
            let h = move |_ctx: Ctx, _a: Args<Item>| {
                let r = ops_of(&result);
                async move { r }
            };
            if is_sealed {
                def.event(name, sealed(h))
            } else {
                def.event(name, h)
            }
        } else {
            let h = move |_ctx: Ctx| {
                let r = ops_of(&result);
                async move { r }
            };
            if is_sealed {
                def.event(name, sealed(h))
            } else {
                def.event(name, h)
            }
        };
        views.insert(path.to_owned(), def);
    }
    for (path, def) in views {
        app = app.view(&path, def);
    }
    app
}

pub fn build(fx: &Value) -> AppHandle {
    app(fx).build()
}

fn register_global(app: App, name: &str, result: Value, is_sealed: bool) -> App {
    let h = move |_ctx: Ctx| {
        let r = ops_of(&result);
        async move { r }
    };
    if is_sealed {
        app.event(name, sealed(h))
    } else {
        app.event(name, h)
    }
}

fn register_global_item(app: App, name: &str, result: Value, is_sealed: bool) -> App {
    let h = move |_ctx: Ctx, _a: Args<Item>| {
        let r = ops_of(&result);
        async move { r }
    };
    if is_sealed {
        app.event(name, sealed(h))
    } else {
        app.event(name, h)
    }
}
