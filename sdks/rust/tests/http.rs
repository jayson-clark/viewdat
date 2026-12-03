#![cfg(all(feature = "compression", feature = "schema", feature = "sealing"))]
//! HTTP conformance (spec/conformance/fixtures/http): statuses, error codes,
//! routing, caching headers, conditional requests, and compression, through
//! `AppHandle::handle`.

mod support;

use bytes::Bytes;
use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;
use support::HandleBytes;
use support::http_app::build;
use viewdat::__private::jcs;

fn decode(encoding: Option<&str>, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    match encoding {
        Some("gzip") => {
            flate2::read::GzDecoder::new(body)
                .read_to_end(&mut out)
                .unwrap();
        }
        Some("br") => {
            brotli::Decompressor::new(body, 4096)
                .read_to_end(&mut out)
                .unwrap();
        }
        _ => out = body.to_vec(),
    }
    out
}

fn set(s: &str) -> Vec<String> {
    let mut v: Vec<String> = s
        .split(',')
        .map(|x| x.trim().to_ascii_lowercase())
        .filter(|x| !x.is_empty())
        .collect();
    v.sort();
    v
}

/// The body with every `error` object reduced to what the fixture checks.
fn errors_as_checked(got: &mut Value, want: &Value) {
    if let (Some(ge), Some(we)) = (got.get_mut("error"), want.get("error")) {
        let mut e = serde_json::Map::new();
        e.insert("code".into(), ge["code"].clone());
        if let Some(m) = we.get("message") {
            e.insert(
                "message".into(),
                Value::Bool(ge.get("message").is_some_and(Value::is_string)),
            );
            let _ = m;
        }
        *ge = Value::Object(e);
    }
}

/// Replaces each `sealed` string of an action with its opened form `{ kid, e, a, p }` (SDKs serialize the
/// payload differently, so the fixtures compare the decoded one). The MACs are checked by the unit tests of the
/// seal module and by the other runners.
fn open_seals(v: &mut Value) {
    match v {
        Value::Array(a) => a.iter_mut().for_each(open_seals),
        Value::Object(m) => {
            for (k, x) in m.iter_mut() {
                let opened = (k == "sealed")
                    .then(|| x.as_str().and_then(open_seal))
                    .flatten();
                match opened {
                    Some(o) => *x = o,
                    None => open_seals(x),
                }
            }
        }
        _ => {}
    }
}

fn open_seal(s: &str) -> Option<Value> {
    let mut parts = s.split('.');
    let (kid, payload) = (parts.next()?, parts.next()?);
    let (mut bytes, mut acc, mut bits) = (Vec::new(), 0u32, 0);
    for c in payload.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        acc = acc << 6 | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    let mut o: serde_json::Map<String, Value> = serde_json::from_slice(&bytes).ok()?;
    o.insert("kid".into(), kid.into());
    Some(Value::Object(o))
}

/// `bodyContains`: every member given is present with a value that contains the given one; arrays and scalars are equal.
fn contains(got: &Value, want: &Value) -> bool {
    match (got, want) {
        (Value::Object(g), Value::Object(w)) => w
            .iter()
            .all(|(k, w)| g.get(k).is_some_and(|g| contains(g, w))),
        _ => jcs(got) == jcs(want),
    }
}

#[tokio::test]
async fn every_http_fixture_matches() {
    if !support::has_spec() {
        return;
    }
    let fixtures = support::fixtures("http");
    assert!(!fixtures.is_empty());
    let mut failures = Vec::new();
    for (name, fx) in &fixtures {
        let app = build(fx);
        let mut captures: HashMap<String, String> = HashMap::new();
        for (i, r) in fx["requests"].as_array().unwrap().iter().enumerate() {
            let what = format!(
                "{name} / {} / request {i} ({})",
                fx["description"],
                r["description"].as_str().unwrap_or("")
            );
            let method = r["method"].as_str().unwrap();
            let mut headers: Vec<(String, String)> = vec![
                ("Accept".into(), "application/vnd.viewdat+json".into()),
                ("Viewdat-Protocol".into(), "1.0".into()),
            ];
            if method == "POST" {
                headers.push(("Content-Type".into(), "application/json".into()));
            }
            for (k, v) in r["headers"].as_object().into_iter().flatten() {
                headers.retain(|(x, _)| !x.eq_ignore_ascii_case(k));
                if let Some(v) = v.as_str() {
                    let mut v = v.to_owned();
                    for (c, val) in &captures {
                        v = v.replace(&format!("{{{{{c}}}}}"), val);
                    }
                    headers.push((k.clone(), v));
                }
            }
            let body = match &r["body"] {
                Value::Null => Bytes::new(),
                Value::String(s) => Bytes::from(s.clone()),
                other => Bytes::from(other.to_string()),
            };
            let mut b = http::Request::builder().method(method).uri(format!(
                "http://viewdat.test{}",
                r["path"].as_str().unwrap()
            ));
            for (k, v) in &headers {
                b = b.header(k, v);
            }
            // A Rust `String` holds no lone surrogate, so the view that exists to test one can't be built (see support::fixtures).
            if r["description"]
                .as_str()
                .is_some_and(|d| d.contains("lone surrogate"))
            {
                continue;
            }
            let res = app.handle_bytes(b.body(body).unwrap()).await;
            let exp = &r["expect"];
            let status = res.status().as_u16();
            if exp["status"].as_u64() != Some(status as u64) {
                failures.push(format!(
                    "{what}: status {status}, expected {}",
                    exp["status"]
                ));
                continue;
            }
            let hv = |n: &str| {
                res.headers()
                    .get(n)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned)
            };
            for (k, want) in exp["headers"].as_object().into_iter().flatten() {
                let got = hv(k);
                let ok = match want {
                    Value::Null => got.is_none(),
                    Value::String(w) => match &got {
                        Some(g)
                            if [
                                "vary",
                                "cache-control",
                                "allow",
                                "access-control-allow-methods",
                                "access-control-allow-headers",
                                "access-control-expose-headers",
                            ]
                            .contains(&k.to_ascii_lowercase().as_str()) =>
                        {
                            set(g) == set(w)
                        }
                        Some(g) => g == w,
                        None => false,
                    },
                    Value::Object(o) => {
                        if let Some(c) = o.get("capture").and_then(Value::as_str) {
                            match &got {
                                Some(g) => {
                                    captures.insert(c.to_owned(), g.clone());
                                    true
                                }
                                None => false,
                            }
                        } else if let Some(c) = o.get("equals").and_then(Value::as_str) {
                            got.as_ref() == captures.get(c)
                        } else if let Some(c) = o.get("differs").and_then(Value::as_str) {
                            got.is_none() || got.as_ref() != captures.get(c)
                        } else {
                            false
                        }
                    }
                    _ => false,
                };
                if !ok {
                    failures.push(format!("{what}: header {k} is {got:?}, expected {want}"));
                }
            }
            let raw = decode(hv("content-encoding").as_deref(), res.body());
            if exp["bodySorted"] == true {
                let text = String::from_utf8_lossy(&raw);
                let parsed: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
                if jcs(&parsed) != text {
                    failures.push(format!(
                        "{what}: the body isn't compact JSON with sorted keys: {text}"
                    ));
                }
            }
            if let Some(want) = exp.get("bodyContains") {
                let got: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
                if !contains(&got, want) {
                    failures.push(format!(
                        "{what}:\n  expected to contain {want}\n  got {got}"
                    ));
                }
            }
            if let Some(want) = exp.get("body") {
                match want {
                    Value::Null => {
                        if !raw.is_empty() {
                            failures.push(format!(
                                "{what}: expected an empty body, got {}",
                                String::from_utf8_lossy(&raw)
                            ));
                        }
                    }
                    want => {
                        let mut got: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
                        errors_as_checked(&mut got, want);
                        open_seals(&mut got);
                        if jcs(&got) != jcs(want) {
                            failures.push(format!("{what}:\n  expected {want}\n  got      {got}"));
                        }
                    }
                }
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
