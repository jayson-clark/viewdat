//! The CORS helper (http.md §9).

use crate::http::Body;
use http::{HeaderMap, HeaderValue, Method, Response, StatusCode, header};

/// Request headers a preflight allows: those of http.md §2, plus `Authorization` and `Content-Type`.
const ALLOW_HEADERS: &str = "Content-Type, Authorization, Viewdat-Protocol, Viewdat-Catalog, Viewdat-Platform, Viewdat-App-Version, Viewdat-Locale, Viewdat-Timezone, Viewdat-Idempotency-Key, If-None-Match, Last-Event-ID";

/// The CORS helper (http.md §9): `App::cors(Cors::new(["https://app.example.com"]).credentials(true))`.
///
/// It answers preflights from listed origins itself, before routing and
/// authentication; adds `Access-Control-Allow-Origin` (the matched origin,
/// never `*`), the exposed headers, and with [`credentials`](Cors::credentials)
/// `Access-Control-Allow-Credentials` to every response for a listed origin,
/// errors included; and puts `Vary: Origin` on every response. An origin that
/// isn't listed is served as if the helper weren't there, with no
/// `Access-Control-*` header. The Viewdat CSRF defense (a custom header plus a
/// JSON content type) holds exactly when CORS is strict like this.
#[derive(Debug, Clone)]
#[must_use]
pub struct Cors {
    origins: Vec<String>,
    credentials: bool,
    allow_headers: String,
}

impl Cors {
    /// Allows these exact origins, in the form browsers send (`scheme://host[:port]`,
    /// lower case, no path, no trailing slash, no default port: `https://app.example.com`,
    /// `http://localhost:5173`).
    ///
    /// # Panics
    /// At startup, on an empty list, `*`, `null`, or any other string that isn't such an origin.
    pub fn new<S: Into<String>>(origins: impl IntoIterator<Item = S>) -> Cors {
        let origins: Vec<String> = origins.into_iter().map(Into::into).collect();
        assert!(
            !origins.is_empty(),
            "viewdat: Cors::new needs at least one origin (an API that really is public writes its own middleware)"
        );
        for o in &origins {
            if let Err(why) = check_origin(o) {
                panic!("viewdat: CORS origin {o:?}: {why}");
            }
        }
        Cors {
            origins,
            credentials: false,
            allow_headers: ALLOW_HEADERS.to_owned(),
        }
    }

    /// `Access-Control-Allow-Credentials: true`, for apps that authenticate with cookies. Default off.
    pub fn credentials(mut self, on: bool) -> Self {
        self.credentials = on;
        self
    }

    /// Extra request headers the app's own clients send (a tenant or API-key header), added to the fixed allow-list.
    ///
    /// # Panics
    /// At startup, on a name that isn't an HTTP token.
    pub fn headers<S: AsRef<str>>(mut self, names: impl IntoIterator<Item = S>) -> Self {
        for n in names {
            let n = n.as_ref();
            assert!(
                !n.is_empty()
                    && n.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&c)),
                "viewdat: CORS header {n:?} isn't an HTTP token"
            );
            self.allow_headers.push_str(", ");
            self.allow_headers.push_str(n);
        }
        self
    }

    /// The request's `Origin` when it is listed (byte for byte).
    pub(crate) fn allowed<'a>(&self, headers: &'a HeaderMap) -> Option<&'a str> {
        let o = headers.get(header::ORIGIN)?.to_str().ok()?;
        self.origins.iter().any(|a| a == o).then_some(o)
    }

    /// The answer to a preflight: an `OPTIONS` with a listed `Origin` and `Access-Control-Request-Method`.
    pub(crate) fn preflight(
        &self,
        method: &Method,
        headers: &HeaderMap,
        origin: Option<&str>,
    ) -> Option<Response<Body>> {
        let origin = origin?;
        if method != Method::OPTIONS || !headers.contains_key(header::ACCESS_CONTROL_REQUEST_METHOD)
        {
            return None;
        }
        let mut res = Response::new(Body::empty());
        *res.status_mut() = StatusCode::NO_CONTENT;
        let h = res.headers_mut();
        self.allow(h, origin);
        h.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, HEAD, POST"),
        );
        if let Ok(v) = HeaderValue::from_str(&self.allow_headers) {
            h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, v);
        }
        h.insert(
            header::ACCESS_CONTROL_MAX_AGE,
            HeaderValue::from_static("600"),
        );
        vary_origin(h);
        Some(res)
    }

    /// Adds the CORS headers of an actual response.
    pub(crate) fn decorate(&self, res: &mut Response<Body>, origin: Option<&str>) {
        let h = res.headers_mut();
        if let Some(origin) = origin {
            self.allow(h, origin);
            h.insert(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                HeaderValue::from_static("ETag, Viewdat-Protocol, Retry-After"),
            );
        }
        vary_origin(h);
    }

    fn allow(&self, h: &mut HeaderMap, origin: &str) {
        if let Ok(v) = HeaderValue::from_str(origin) {
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
        }
        if self.credentials {
            h.insert(
                header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
                HeaderValue::from_static("true"),
            );
        }
    }
}

/// `Vary: Origin`, added to whatever `Vary` is there.
fn vary_origin(h: &mut HeaderMap) {
    let existing: Vec<String> = h
        .get_all(header::VARY)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .map(str::to_owned)
        .collect();
    let joined = existing.join(", ");
    if joined
        .split(',')
        .map(str::trim)
        .any(|t| t == "*" || t.eq_ignore_ascii_case("origin"))
    {
        return;
    }
    let value = if joined.is_empty() {
        "Origin".to_owned()
    } else {
        format!("{joined}, Origin")
    };
    if let Ok(v) = HeaderValue::from_str(&value) {
        h.insert(header::VARY, v);
    }
}

fn check_origin(o: &str) -> Result<(), &'static str> {
    if o == "*" || o == "null" {
        return Err("a wildcard or the opaque origin can't be listed");
    }
    let (scheme, rest) = o.split_once("://").ok_or("expected scheme://host[:port]")?;
    let scheme_ok = scheme
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_lowercase)
        && scheme
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"+-.".contains(&c));
    if !scheme_ok {
        return Err("the scheme must be lower case");
    }
    // `host[:port]`, with an IPv6 host in brackets.
    let (host, port) = match rest.strip_prefix('[') {
        Some(v6) => {
            let (inside, after) = v6.split_once(']').ok_or("an unclosed [")?;
            let ok = !inside.is_empty()
                && inside.bytes().all(|c| {
                    c.is_ascii_hexdigit() && !c.is_ascii_uppercase() || c == b':' || c == b'.'
                });
            if !ok {
                return Err("expected a lower-case IPv6 address in brackets");
            }
            (
                inside,
                after.strip_prefix(':').or(after.is_empty().then_some("")),
            )
        }
        None => match rest.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (rest, Some("")),
        },
    };
    let host_ok = !host.is_empty()
        && (rest.starts_with('[')
            || host
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'.'));
    if !host_ok {
        return Err("the host must be lower case, with no path, query, or trailing slash");
    }
    let port = port.ok_or("an unexpected character after the host")?;
    if rest.contains(':') && !rest.starts_with('[') && port.is_empty() {
        return Err("an empty port");
    }
    if !port.is_empty() {
        let n: u32 = port
            .parse()
            .ok()
            .filter(|n| {
                (1..=65535).contains(n)
                    && !port.starts_with('0')
                    && port.bytes().all(|c| c.is_ascii_digit())
            })
            .ok_or("the port must be a number from 1 to 65535")?;
        if (scheme == "https" && n == 443) || (scheme == "http" && n == 80) {
            return Err("a default port is never part of an Origin: browsers omit it");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins_are_validated() {
        for ok in [
            "https://app.example.com",
            "http://localhost:5173",
            "https://x:8443",
            "http://[::1]:3000",
            "capacitor://localhost",
        ] {
            assert_eq!(check_origin(ok), Ok(()), "{ok}");
        }
        for bad in [
            "*",
            "null",
            "",
            "app.example.com",
            "https://App.example.com",
            "HTTPS://app.example.com",
            "https://app.example.com/",
            "https://app.example.com/path",
            "https://app.example.com?x=1",
            "https://x:443",
            "http://x:80",
            "https://x:",
            "https://x:0",
            "https://x:99999",
            "https://x:08080",
            "https://x@y",
            "https://[::1",
        ] {
            assert!(check_origin(bad).is_err(), "{bad}");
        }
    }

    #[test]
    #[should_panic(expected = "at least one origin")]
    fn an_empty_list_is_a_startup_error() {
        let _ = Cors::new(Vec::<String>::new());
    }

    #[test]
    #[should_panic(expected = "wildcard")]
    fn a_wildcard_is_a_startup_error() {
        let _ = Cors::new(["*"]);
    }

    #[test]
    #[should_panic(expected = "HTTP token")]
    fn a_header_that_isnt_a_token_is_a_startup_error() {
        let _ = Cors::new(["https://a.example"]).headers(["X Tenant"]);
    }

    #[test]
    fn vary_origin_is_appended_once() {
        let mut h = HeaderMap::new();
        vary_origin(&mut h);
        assert_eq!(h["vary"], "Origin");
        h.insert(
            header::VARY,
            HeaderValue::from_static("Accept, Accept-Encoding"),
        );
        vary_origin(&mut h);
        assert_eq!(h["vary"], "Accept, Accept-Encoding, Origin");
        vary_origin(&mut h);
        assert_eq!(h["vary"], "Accept, Accept-Encoding, Origin");
    }
}
