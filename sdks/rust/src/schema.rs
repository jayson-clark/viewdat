//! The development-mode JSON Schema subset validator's string keywords
//! (`pattern`, `format`), and a public entry point for validating any value,
//! such as event args, against a schema.
//!
//! `pattern` uses the `fancy-regex` crate, whose syntax is close to but not the
//! same as ECMA-262 (what catalogs and the other SDKs use): a pattern it can't
//! compile matches nothing, `\d`, `\w` and `\s` are Unicode-aware here and ASCII in ECMA-262 without
//! the `u` flag, and `$` matches only at the end of the text. The usual
//! `^[A-Z]+$` / `^\d{3}-\d{4}$` shapes behave identically.
//!
//! `format` checks `date-time`, `date`, `email`, `uri`, and `uuid`; unknown
//! formats are ignored, as JSON Schema says.

use fancy_regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

/// Validates `value` against `schema` (a JSON Schema 2020-12 subset: `$ref`
/// into `schema` itself, `type`, `enum`, `const`, `properties`, `required`,
/// `additionalProperties`, `items`, numeric/length/item bounds,
/// `anyOf`/`oneOf`/`allOf`, `pattern`, `format`). Returns every problem found,
/// each prefixed with its path. Validation is strict: no type coercion.
///
/// This is what the SDK runs in development mode for props and app-action
/// params; use it for event args that need more than serde's types
/// (ranges, patterns, formats):
///
/// ```
/// use viewdat::{json, validate_schema};
/// let schema = json!({ "type": "object", "required": ["sku"],
///     "properties": { "sku": { "type": "string", "pattern": "^[A-Z]+$" } } });
/// assert!(validate_schema(&schema, &json!({ "sku": "AB" })).is_ok());
/// assert!(validate_schema(&schema, &json!({ "sku": "ab" })).is_err());
/// ```
pub fn validate_schema(schema: &Value, value: &Value) -> Result<(), Vec<String>> {
    let mut issues = Vec::new();
    crate::catalog::check(schema, schema, value, "", &mut issues, 0);
    if issues.is_empty() {
        Ok(())
    } else {
        Err(issues)
    }
}

type Cache = Mutex<HashMap<String, Option<Arc<Regex>>>>;

/// Whether `text` matches the (unanchored) `pattern`. A pattern this crate
/// can't compile matches nothing: ignoring it would let any value through.
pub(crate) fn pattern_ok(pattern: &str, text: &str) -> bool {
    static CACHE: OnceLock<Cache> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let re = {
        let mut map = cache.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(pattern.to_owned())
            .or_insert_with(|| Regex::new(pattern).ok().map(Arc::new))
            .clone()
    };
    re.is_some_and(|re| re.is_match(text).unwrap_or(false))
}

/// Whether `text` is a valid `format`; unknown formats always are.
pub(crate) fn format_ok(format: &str, text: &str) -> bool {
    match format {
        "date-time" => date_time(text),
        "date" => date(text),
        "email" => email(text),
        "uri" => uri(text),
        "uuid" => uuid(text),
        _ => true,
    }
}

fn digits(s: &str, n: usize) -> Option<u32> {
    (s.len() == n && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok())?
}

fn date(s: &str) -> bool {
    let mut it = s.split('-');
    let (Some(y), Some(m), Some(d), None) = (it.next(), it.next(), it.next(), it.next()) else {
        return false;
    };
    let (Some(y), Some(m), Some(d)) = (digits(y, 4), digits(m, 2), digits(d, 2)) else {
        return false;
    };
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let days = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&d)
}

/// RFC 3339 `date-time`: `2026-12-01T10:30:00Z`, `...:00.123+02:00`.
fn date_time(s: &str) -> bool {
    let Some((d, t)) = s.split_once(['T', 't']) else {
        return false;
    };
    if !date(d) {
        return false;
    }
    let (time, offset) = if let Some(t) = t.strip_suffix(['Z', 'z']) {
        (t, None)
    } else if let Some(i) = t.rfind(['+', '-']) {
        (&t[..i], Some(&t[i + 1..]))
    } else {
        return false;
    };
    if let Some(o) = offset {
        let Some((h, m)) = o.split_once(':') else {
            return false;
        };
        if !matches!((digits(h, 2), digits(m, 2)), (Some(h), Some(m)) if h <= 23 && m <= 59) {
            return false;
        }
    }
    let (hms, frac) = match time.split_once('.') {
        Some((a, f)) => (a, Some(f)),
        None => (time, None),
    };
    if frac.is_some_and(|f| f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    let mut it = hms.split(':');
    let (Some(h), Some(m), Some(sec), None) = (it.next(), it.next(), it.next(), it.next()) else {
        return false;
    };
    matches!((digits(h, 2), digits(m, 2), digits(sec, 2)),
        (Some(h), Some(m), Some(s)) if h <= 23 && m <= 59 && s <= 60)
}

/// `local@domain`: a non-empty local part without spaces or a second `@`, and
/// dot-separated domain labels of letters, digits and inner hyphens.
fn email(s: &str) -> bool {
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    let local_ok = !local.is_empty()
        && local.len() <= 64
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && local
            .chars()
            .all(|c| c.is_alphanumeric() || "!#$%&'*+/=?^_`{|}~.-".contains(c));
    local_ok
        && !domain.is_empty()
        && domain.split('.').all(|l| {
            !l.is_empty()
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.chars().all(|c| c.is_alphanumeric() || c == '-')
        })
}

/// An absolute URI (RFC 3986): `scheme:` then characters from the URI set,
/// with well-formed percent escapes.
fn uri(s: &str) -> bool {
    let Some((scheme, rest)) = s.split_once(':') else {
        return false;
    };
    let mut sc = scheme.chars();
    if !sc.next().is_some_and(|c| c.is_ascii_alphabetic())
        || !sc.all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c))
    {
        return false;
    }
    let b = rest.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' => {
                if !(i + 2 < b.len()
                    && b[i + 1].is_ascii_hexdigit()
                    && b[i + 2].is_ascii_hexdigit())
                {
                    return false;
                }
                i += 3;
                continue;
            }
            c if c.is_ascii_alphanumeric() || b"-._~:/?#[]@!$&'()*+,;=".contains(&c) => {}
            _ => return false,
        }
        i += 1;
    }
    true
}

fn uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats() {
        for (f, ok, bad) in [
            ("date", "2024-02-29", "2023-02-29"),
            ("date", "2026-12-01", "2026-13-01"),
            ("date-time", "2026-12-01T10:30:00Z", "2026-12-01 10:30:00Z"),
            (
                "date-time",
                "2026-12-01T10:30:00.5+02:00",
                "2026-12-01T25:30:00Z",
            ),
            (
                "date-time",
                "2026-12-01t10:30:60-05:30",
                "2026-12-01T10:30:00",
            ),
            ("email", "a.b+c@example.com", "a@@example.com"),
            ("email", "user@localhost", "no-at-sign"),
            ("email", "x@good-1.com", "x@-bad.com"),
            ("email", "x@a.com", "x@bad..com"),
            (
                "uri",
                "https://example.com/a%20b?q=1#f",
                "https://example.com/a b",
            ),
            ("uri", "mailto:a@b.co", "/relative/path"),
            ("uri", "urn:isbn:0451450523", "http://x/%zz"),
            (
                "uuid",
                "123e4567-e89b-12d3-a456-426614174000",
                "123e4567e89b12d3a456426614174000",
            ),
        ] {
            assert!(format_ok(f, ok), "{f} {ok}");
            assert!(!format_ok(f, bad), "{f} {bad}");
        }
        assert!(
            format_ok("ipv4", "not an ip"),
            "unknown formats are ignored"
        );
        assert!(format_ok("uri", "http://x/%41"));
    }

    #[test]
    fn patterns_are_unanchored_and_bad_patterns_match_nothing() {
        assert!(pattern_ok("^[A-Z]+$", "AB"));
        assert!(!pattern_ok("^[A-Z]+$", "ab"));
        assert!(pattern_ok("b", "abc"));
        assert!(pattern_ok("^(?!x)[a-z]+$", "abc") && !pattern_ok("^(?!x)[a-z]+$", "xyz"));
        assert!(!pattern_ok("(", "("));
    }
}
