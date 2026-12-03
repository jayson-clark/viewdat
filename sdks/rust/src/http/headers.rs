//! Response header logic: ETags (http.md §3.1), `Vary` and `Cache-Control`
//! (§7), and `Accept-Encoding` negotiation (§8).

use crate::app::{ALL_DIMENSIONS, Dimension, ViewHeaders};
use crate::util::B64_ALPHABET;
use http::HeaderValue;

/// Responses larger than this are compressed (http.md §8).
pub const COMPRESS_THRESHOLD: usize = 1024;
/// Responses at least this large are compressed on tokio's blocking pool
/// (`spawn_blocking`) instead of on the async worker: brotli at quality 4
/// takes about 0.5 ms for 64 KiB of JSON.
pub const BLOCKING_COMPRESS_BYTES: usize = 64 * 1024;
/// Compressed responses smaller than this use gzip when the client accepts it:
/// on a few KB, brotli's fixed setup costs about twice gzip's CPU for about the
/// same size (a 3 KB view: 26 µs and 813 bytes at quality 4, 12 µs and 815 with gzip).
pub const BROTLI_MIN_BYTES: usize = 4096;

// ── ETags (http.md §3.1) ────────────────────────────────────────────────────

/// The quoted ETag of `input`: its 128-bit XXH3 hash, base64url (22 characters).
/// ETags are opaque and SDK-specific (http.md §3.1); XXH3 is 8× (3 KB) to 15× (260 KB)
/// faster than the SHA-1 used before, and a collision needs control of both bodies,
/// which an ETag (not a security boundary) tolerates.
pub(crate) fn etag_bytes(input: &[u8]) -> [u8; 24] {
    let h = xxhash_rust::xxh3::xxh3_128(input).to_be_bytes();
    let mut b = [0u8; 18];
    b[..16].copy_from_slice(&h);
    // 22 base64url characters carry 132 bits: all 128, then four zero bits.
    let mut out = [b'"'; 24];
    let mut k = 0;
    for chunk in b.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (chunk[1] as u32) << 8 | chunk[2] as u32;
        for j in 0..4 {
            if k < 22 {
                out[1 + k] = B64_ALPHABET[(n >> (18 - 6 * j) & 63) as usize];
                k += 1;
            }
        }
    }
    out
}

/// A strong ETag of `input`: 128-bit XXH3, base64url, quoted.
pub fn etag_of(input: &[u8]) -> String {
    String::from_utf8(etag_bytes(input).to_vec()).expect("ASCII")
}

/// [`etag_bytes`] as a header value.
pub(crate) fn etag_header(input: &[u8]) -> HeaderValue {
    HeaderValue::from_bytes(&etag_bytes(input)).expect("ASCII")
}

/// Whether `If-None-Match` matches `etag` (weak comparison, as RFC 9110 requires for If-None-Match).
pub(crate) fn matches_etag(if_none_match: Option<&str>, etag: &str) -> bool {
    let Some(inm) = if_none_match else {
        return false;
    };
    let bare = etag.strip_prefix("W/").unwrap_or(etag);
    inm.split(',')
        .map(str::trim)
        .any(|t| t == "*" || t.strip_prefix("W/").unwrap_or(t) == bare)
}

// ── Caching (http.md §7) ────────────────────────────────────────────────────

/// `Vary` and `Cache-Control` of a view, computed once at registration. No `varies` means it
/// varies on everything, including the user.
pub(crate) fn view_headers(varies: Option<&[Dimension]>, cache: Option<&str>) -> ViewHeaders {
    let (vary, cache_control) = cache_headers(varies, cache);
    let header = |name: &str, v: &str| {
        HeaderValue::from_str(v).unwrap_or_else(|_| panic!("viewdat: invalid {name} value {v:?}"))
    };
    ViewHeaders {
        vary: header("Vary", &vary),
        cache_control: header("Cache-Control", &cache_control),
    }
}

/// `Vary` and `Cache-Control` for a view.
pub(crate) fn cache_headers(varies: Option<&[Dimension]>, cache: Option<&str>) -> (String, String) {
    let v = varies.unwrap_or(&ALL_DIMENSIONS);
    let mut vary = vec!["Accept", "Viewdat-Protocol", "Accept-Encoding"];
    for k in v {
        match k {
            Dimension::Locale => vary.push("Viewdat-Locale"),
            Dimension::Timezone => vary.push("Viewdat-Timezone"),
            Dimension::Platform => vary.push("Viewdat-Platform"),
            Dimension::Catalog => vary.push("Viewdat-Catalog"),
            Dimension::User => {}
        }
    }
    let personal = v.contains(&Dimension::User);
    let cache_control = match cache {
        None | Some("") => (if personal {
            "private, no-cache"
        } else {
            "no-cache"
        })
        .to_owned(),
        Some(c) if personal => {
            // Personalized output is never shared-cacheable, whatever the view asked for.
            let mut parts = vec!["private".to_owned()];
            for d in c.split(',').map(str::trim).filter(|d| !d.is_empty()) {
                let l = d.to_ascii_lowercase();
                if l != "public" && l != "private" && !l.starts_with("s-maxage=") {
                    parts.push(d.to_owned());
                }
            }
            parts.join(", ")
        }
        Some(c) => c.to_owned(),
    };
    (vary.join(", "), cache_control)
}

// ── Compression (http.md §8) ────────────────────────────────────────────────

/// Picks `br` or `gzip` from an Accept-Encoding header (honoring `q=0`), preferring brotli.
pub(crate) fn pick_encoding(accept_encoding: Option<&str>) -> Option<&'static str> {
    let (br, gzip) = accepted(accept_encoding?);
    if br {
        Some("br")
    } else if gzip {
        Some("gzip")
    } else {
        None
    }
}

/// The encoding for a `len`-byte response (http.md §8): none up to
/// [`COMPRESS_THRESHOLD`], gzip (else brotli) below [`BROTLI_MIN_BYTES`], and
/// brotli (else gzip) from there up.
pub fn pick_encoding_for(accept_encoding: Option<&str>, len: usize) -> Option<&'static str> {
    if len <= COMPRESS_THRESHOLD {
        return None;
    }
    let (br, gzip) = accepted(accept_encoding?);
    match (br, gzip) {
        (true, true) if len < BROTLI_MIN_BYTES => Some("gzip"),
        (true, _) => Some("br"),
        (false, true) => Some("gzip"),
        (false, false) => None,
    }
}

/// Whether `br` and `gzip` are acceptable (q > 0, directly or through `*`;
/// `x-gzip` counts as gzip). The one Accept-Encoding parser of the SDK:
/// responses, progressive documents, and SSE connections all use it.
fn accepted(accept_encoding: &str) -> (bool, bool) {
    if !cfg!(feature = "compression") {
        return (false, false);
    }
    let (mut br, mut gzip, mut any) = (None, None, None);
    for part in accept_encoding.split(',') {
        let mut it = part.trim().split(';');
        let Some(name) = it.next().map(str::trim).filter(|n| !n.is_empty()) else {
            continue;
        };
        let q = it
            .map(str::trim)
            .find_map(|p| p.strip_prefix("q=").or_else(|| p.strip_prefix("Q=")))
            .map(|v| v.trim().parse::<f64>().unwrap_or(0.0))
            .unwrap_or(1.0);
        // The first mention of a coding counts.
        let slot = if name.eq_ignore_ascii_case("br") {
            &mut br
        } else if name.eq_ignore_ascii_case("gzip") || name.eq_ignore_ascii_case("x-gzip") {
            &mut gzip
        } else if name == "*" {
            &mut any
        } else {
            continue;
        };
        slot.get_or_insert(q);
    }
    let ok = |q: Option<f64>| q.or(any).unwrap_or(0.0) > 0.0;
    (ok(br), ok(gzip))
}

/// Whether an Accept-Encoding header accepts gzip (q > 0).
pub(crate) fn accepts_gzip(accept_encoding: Option<&str>) -> bool {
    accept_encoding.is_some_and(|ae| accepted(ae).1)
}

/// Compresses with brotli (quality 4: dynamic responses can't afford 11, and
/// 4–6 already gets most of the ratio on repetitive JSON) or gzip (level 6).
#[cfg(feature = "compression")]
pub(crate) fn compress(body: &[u8], encoding: &str) -> Vec<u8> {
    if encoding == "br" {
        crate::compress::brotli(body)
    } else {
        crate::compress::gzip(body)
    }
}

/// Without the `compression` feature: the body as is.
#[cfg(not(feature = "compression"))]
pub(crate) fn compress(body: &[u8], _encoding: &str) -> Vec<u8> {
    body.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn etags_are_22_quoted_base64url_characters() {
        let e = etag_of(b"hello");
        assert_eq!(e.len(), 24);
        assert!(e.starts_with('"') && e.ends_with('"'));
        assert!(e[1..23].bytes().all(crate::util::is_b64url));
        assert_ne!(e, etag_of(b"hellp"));
    }
}
