//! What the client told us about itself (http.md §2).

use crate::action::BUILTIN_ACTIONS;
use crate::app::Dimension;
use crate::catalog::Catalog;
use crate::error::{Error, Result};
use crate::expand::dimension_bit;
use http::HeaderMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};

/// Client info parsed from the request headers.
#[derive(Clone, Debug)]
pub(crate) struct ParsedClient {
    /// `Viewdat-Protocol`; `"1.0"` when absent.
    pub(crate) protocol: String,
    /// The client's catalog name (always the server's; another name is rejected).
    pub(crate) catalog_name: String,
    /// From `Viewdat-Catalog: name@N`; the server catalog's own version when absent.
    pub(crate) catalog_version: u32,
    /// `Viewdat-Platform` (`ios`, `android`, `web`, ...).
    pub(crate) platform: Option<String>,
    /// `Viewdat-App-Version`.
    pub(crate) app_version: Option<String>,
    /// `Viewdat-Locale` (the only locale input; `None` means the server's default).
    pub(crate) locale: Option<String>,
    /// IANA time zone from `Viewdat-Timezone`.
    pub(crate) timezone: Option<String>,
    catalog: Arc<Catalog>,
}

fn header<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// `"MAJOR.MINOR"` → (major, minor), each compared as an integer (`1.10` is above `1.9`).
pub(crate) fn parse_version(v: &str) -> Option<(u32, u32)> {
    let (a, b) = v.split_once('.')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit());
    if !digits(a) || !digits(b) {
        return None;
    }
    Some((a.parse().ok()?, b.parse().ok()?))
}

impl ParsedClient {
    /// Parses the client headers: 426 for another protocol major version, 400
    /// for a malformed header or another catalog's name.
    pub(crate) fn from_headers(
        headers: &HeaderMap,
        catalog: &Arc<Catalog>,
    ) -> Result<ParsedClient> {
        // A request without the header counts as 1.0 (protocol §8).
        let protocol = header(headers, "viewdat-protocol")
            .unwrap_or("1.0")
            .to_owned();
        let Some((major, _minor)) = parse_version(&protocol) else {
            return Err(Error::bad_request(
                "invalid_request",
                format!("malformed Viewdat-Protocol \"{protocol}\""),
            ));
        };
        if major != crate::PROTOCOL_MAJOR {
            return Err(Error::new("protocol_unsupported")
                .with_status(426)
                .with_message(format!(
                    "this server speaks protocol {}; the client sent {protocol}",
                    crate::PROTOCOL_VERSION
                )));
        }

        let mut version = catalog.version();
        if let Some(cat) = header(headers, "viewdat-catalog") {
            let parsed = cat.split_once('@').and_then(|(name, v)| {
                let name_ok = name.bytes().next().is_some_and(|c| c.is_ascii_lowercase())
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-');
                let v_ok = matches!(v.len(), 1..=9) && v.bytes().all(|c| c.is_ascii_digit());
                (name_ok && v_ok).then(|| (name, v.parse::<u32>().ok()))
            });
            let Some((name, Some(v))) = parsed else {
                return Err(Error::bad_request(
                    "invalid_request",
                    format!("malformed Viewdat-Catalog \"{cat}\" (expected name@version)"),
                ));
            };
            if name != catalog.name() {
                return Err(Error::bad_request(
                    "catalog_mismatch",
                    format!(
                        "this server serves catalog \"{}\"; the client sent \"{name}\"",
                        catalog.name()
                    ),
                ));
            }
            // Nothing is newer than the server's own version, and each version is a render variant.
            version = v.min(catalog.version());
        }

        Ok(ParsedClient {
            protocol,
            catalog_name: catalog.name().to_owned(),
            catalog_version: version,
            platform: header(headers, "viewdat-platform").map(str::to_owned),
            app_version: header(headers, "viewdat-app-version").map(str::to_owned),
            locale: header(headers, "viewdat-locale").map(str::to_owned),
            timezone: header(headers, "viewdat-timezone").map(str::to_owned),
            catalog: catalog.clone(),
        })
    }

    fn supports(&self, name: &str) -> bool {
        if BUILTIN_ACTIONS.contains(&name) {
            return true;
        }
        let since = self
            .catalog
            .component_since(name)
            .or_else(|| self.catalog.action_since(name));
        since.is_some_and(|s| s <= self.catalog_version)
    }
}

/// What the client told us about itself (http.md §2), as `ctx.client()` returns it. In development
/// each read of `locale`, `timezone`, `platform`, `catalog_version`, or `supports` is recorded, so
/// a render that reads a dimension its `varies` doesn't declare fails (http.md §7).
#[derive(Clone, Copy, Debug)]
pub struct ClientInfo<'a> {
    info: &'a ParsedClient,
    reads: Option<&'a AtomicU8>,
}

impl<'a> ClientInfo<'a> {
    pub(crate) fn new(info: &'a ParsedClient, reads: Option<&'a AtomicU8>) -> Self {
        ClientInfo { info, reads }
    }

    fn read(&self, v: Dimension) {
        if let Some(r) = self.reads {
            r.fetch_or(dimension_bit(v), Ordering::Relaxed);
        }
    }

    /// `Viewdat-Protocol`; `"1.0"` when absent.
    pub fn protocol(&self) -> &'a str {
        &self.info.protocol
    }
    /// The client's catalog name (always the server's; another name is rejected).
    pub fn catalog_name(&self) -> &'a str {
        &self.info.catalog_name
    }
    /// From `Viewdat-Catalog: name@N`; the server catalog's own version when absent.
    pub fn catalog_version(&self) -> u32 {
        self.read(Dimension::Catalog);
        self.info.catalog_version
    }
    /// `Viewdat-Platform` (`ios`, `android`, `web`, ...).
    pub fn platform(&self) -> Option<&'a str> {
        self.read(Dimension::Platform);
        self.info.platform.as_deref()
    }
    /// `Viewdat-App-Version`.
    pub fn app_version(&self) -> Option<&'a str> {
        self.info.app_version.as_deref()
    }
    /// `Viewdat-Locale`, the only locale input (`None`: use the server's default).
    pub fn locale(&self) -> Option<&'a str> {
        self.read(Dimension::Locale);
        self.info.locale.as_deref()
    }
    /// IANA time zone from `Viewdat-Timezone`.
    pub fn timezone(&self) -> Option<&'a str> {
        self.read(Dimension::Timezone);
        self.info.timezone.as_deref()
    }
    /// Whether this client's catalog version has a component or app action
    /// (built-in actions: always). Branch on it: `if ctx.client().supports(Badge::TYPE) { ... }`.
    pub fn supports(&self, name: &str) -> bool {
        self.read(Dimension::Catalog);
        self.info.supports(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_catalog_version_newer_than_the_servers_is_the_servers() {
        let catalog = Catalog::from_json(
            r#"{ "name": "shop", "version": 3, "minProtocol": "1.0", "components": {} }"#,
        )
        .unwrap();
        let catalog = Arc::new(catalog);
        let version = |sent: &str| {
            let mut h = http::HeaderMap::new();
            h.insert("viewdat-catalog", sent.parse().unwrap());
            ParsedClient::from_headers(&h, &catalog)
                .map(|c| c.catalog_version)
                .ok()
        };
        assert_eq!(version("shop@2"), Some(2));
        assert_eq!(version("shop@4"), Some(3));
        assert_eq!(version("shop@999999999"), Some(3));
        assert_eq!(version("shop@1000000000"), None);
    }
}
