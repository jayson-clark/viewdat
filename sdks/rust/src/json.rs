//! JSON text output: a small writer used by the encoder, ECMAScript number
//! formatting (so output matches `JSON.stringify` byte for byte), and RFC 8785
//! JSON Canonicalization (JCS).

use serde_json::Value;
use std::io::Write as _;

/// How many objects and lists nodes and ops may nest: a tree may have 64 levels of nodes (protocol §11), each up to
/// three levels of JSON. What recurses over them needs a limit, for the end of the stack.
pub(crate) const MAX_NESTING: usize = 256;

/// Whether JSON text nests more than `MAX_NESTING` objects and lists.
pub(crate) fn nests_too_deep(text: &[u8]) -> bool {
    let (mut depth, mut i) = (0, 0);
    while let Some(b) = text.get(i) {
        match b {
            b'{' | b'[' => {
                depth += 1;
                if depth > MAX_NESTING {
                    return true;
                }
            }
            b'}' | b']' => depth = depth.saturating_sub(1),
            b'"' => {
                i += 1;
                while text.get(i).is_some_and(|b| *b != b'"') {
                    i += if text[i] == b'\\' { 2 } else { 1 };
                }
            }
            _ => {}
        }
        i += 1;
    }
    false
}

/// Parses JSON of nodes and ops, up to `MAX_NESTING` deep: serde_json stops at 128 by itself.
pub(crate) fn parse<T: serde::de::DeserializeOwned>(text: &[u8]) -> serde_json::Result<T> {
    if nests_too_deep(text) {
        let e = format!("nested more than {MAX_NESTING} deep");
        return Err(serde::de::Error::custom(e));
    }
    let mut de = serde_json::Deserializer::from_slice(text);
    de.disable_recursion_limit();
    let v = T::deserialize(&mut de)?;
    de.end()?;
    Ok(v)
}

/// Appends JSON text to a byte buffer. The encoder writes canonical output
/// straight into it, without building an intermediate tree.
#[derive(Default)]
pub(crate) struct Writer {
    pub(crate) buf: Vec<u8>,
}

impl Writer {
    pub(crate) fn with_capacity(n: usize) -> Self {
        Writer {
            buf: Vec::with_capacity(n),
        }
    }

    #[inline]
    pub(crate) fn raw(&mut self, s: &str) {
        self.buf.extend_from_slice(s.as_bytes());
    }

    #[inline]
    pub(crate) fn byte(&mut self, b: u8) {
        self.buf.push(b);
    }

    #[inline]
    pub(crate) fn str(&mut self, s: &str) {
        write_str(&mut self.buf, s);
    }

    /// `"key":` (keys here are static field names that never need escaping, or user keys).
    #[inline]
    pub(crate) fn key(&mut self, k: &str) {
        write_str(&mut self.buf, k);
        self.buf.push(b':');
    }

    /// `,"key":` unless this is the first member (then `"key":`).
    #[inline]
    pub(crate) fn member(&mut self, first: &mut bool, k: &str) {
        if !std::mem::take(first) {
            self.buf.push(b',');
        }
        self.key(k);
    }

    #[inline]
    pub(crate) fn value(&mut self, v: &Value) {
        write_value(&mut self.buf, v);
    }

    pub(crate) fn u64(&mut self, n: u64) {
        let _ = write!(self.buf, "{n}");
    }

    pub(crate) fn into_string(self) -> String {
        // Only valid UTF-8 is ever written.
        String::from_utf8(self.buf).expect("the JSON writer produced invalid UTF-8")
    }
}

/// For each byte: 0 if it is written as is, else the character after the
/// backslash (`u` for `\u00XX`).
static ESCAPE: [u8; 256] = {
    let mut t = [0u8; 256];
    let mut i = 0;
    while i < 0x20 {
        t[i] = b'u';
        i += 1;
    }
    t[b'"' as usize] = b'"';
    t[b'\\' as usize] = b'\\';
    t[b'\n' as usize] = b'n';
    t[b'\r' as usize] = b'r';
    t[b'\t' as usize] = b't';
    t[0x08] = b'b';
    t[0x0c] = b'f';
    t
};

/// Whether any of the 8 bytes in `w` needs escaping (`< 0x20`, `"`, or `\\`).
#[inline]
fn any_escape(w: u64) -> bool {
    const ONES: u64 = 0x0101_0101_0101_0101;
    const HIGH: u64 = 0x8080_8080_8080_8080;
    // The usual "has a byte less than n" and "has a zero byte" bit tricks.
    let control = w.wrapping_sub(ONES * 0x20) & !w;
    let q = w ^ (ONES * b'"' as u64);
    let quote = q.wrapping_sub(ONES) & !q;
    let b = w ^ (ONES * b'\\' as u64);
    let backslash = b.wrapping_sub(ONES) & !b;
    (control | quote | backslash) & HIGH != 0
}

/// Writes a JSON string literal, escaped exactly as `JSON.stringify` does.
pub(crate) fn write_str(out: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    out.reserve(bytes.len() + 2);
    out.push(b'"');
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        // Skip 8 bytes at a time while none needs escaping (most strings).
        if let Some(chunk) = bytes[i..].first_chunk::<8>()
            && !any_escape(u64::from_le_bytes(*chunk))
        {
            i += 8;
            continue;
        }
        let b = bytes[i];
        let esc = ESCAPE[b as usize];
        i += 1;
        if esc == 0 {
            continue;
        }
        out.extend_from_slice(&bytes[start..i - 1]);
        if esc == b'u' {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            out.extend_from_slice(&[
                b'\\',
                b'u',
                b'0',
                b'0',
                HEX[(b >> 4) as usize],
                HEX[(b & 0xf) as usize],
            ]);
        } else {
            out.extend_from_slice(&[b'\\', esc]);
        }
        start = i;
    }
    out.extend_from_slice(&bytes[start..]);
    out.push(b'"');
}

/// Writes any JSON value. Object keys come out in `serde_json::Map` order.
pub(crate) fn write_value(out: &mut Vec<u8>, v: &Value) {
    match v {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(true) => out.extend_from_slice(b"true"),
        Value::Bool(false) => out.extend_from_slice(b"false"),
        Value::Number(n) => write_number(out, n),
        Value::String(s) => write_str(out, s),
        Value::Array(a) => {
            out.push(b'[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_value(out, x);
            }
            out.push(b']');
        }
        Value::Object(m) => {
            out.push(b'{');
            for (i, (k, x)) in m.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_str(out, k);
                out.push(b':');
                write_value(out, x);
            }
            out.push(b'}');
        }
    }
}

fn write_number(out: &mut Vec<u8>, n: &serde_json::Number) {
    if let Some(i) = n.as_i64() {
        let _ = write!(out, "{i}");
    } else if let Some(u) = n.as_u64() {
        let _ = write!(out, "{u}");
    } else {
        out.extend_from_slice(es_number(n.as_f64().unwrap_or(0.0)).as_bytes());
    }
}

/// Formats a finite f64 as ECMAScript's `Number.prototype.toString` does
/// (which is also what JCS requires): `1600` not `1600.0`, `1e+21`, `1.5e-7`.
pub fn es_number(x: f64) -> String {
    if x == 0.0 || !x.is_finite() {
        // JSON has no NaN/Infinity; JSON.stringify writes null for them.
        return if x.is_finite() {
            "0".into()
        } else {
            "null".into()
        };
    }
    if x < 0.0 {
        return format!("-{}", es_number(-x));
    }
    // Shortest round-trip digits, in exponent form: "d.ddde±x".
    let e = format!("{x:e}");
    let (mantissa, exp) = e.split_once('e').expect("LowerExp always has an exponent");
    let exp: i32 = exp.parse().expect("LowerExp exponent is an integer");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exp + 1;
    let mut s = String::with_capacity(24);
    if k <= n && n <= 21 {
        s.push_str(&digits);
        for _ in 0..(n - k) {
            s.push('0');
        }
    } else if 0 < n && n <= 21 {
        s.push_str(&digits[..n as usize]);
        s.push('.');
        s.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        s.push_str("0.");
        for _ in 0..(-n) {
            s.push('0');
        }
        s.push_str(&digits);
    } else {
        s.push_str(&digits[..1]);
        if k > 1 {
            s.push('.');
            s.push_str(&digits[1..]);
        }
        s.push('e');
        s.push(if n > 0 { '+' } else { '-' });
        s.push_str(&(n - 1).abs().to_string());
    }
    s
}

/// RFC 8785 JSON Canonicalization Scheme: object keys sorted by UTF-16 code
/// units, ECMAScript number formatting, `JSON.stringify` string escaping.
/// The serialize conformance fixtures compare `jcs(output) == jcs(expect)`.
pub fn jcs(v: &Value) -> String {
    let mut out = Vec::with_capacity(256);
    write_jcs(&mut out, v);
    String::from_utf8(out).expect("JCS output is UTF-8")
}

pub(crate) fn write_jcs(out: &mut Vec<u8>, v: &Value) {
    match v {
        Value::Array(a) => {
            out.push(b'[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write_jcs(out, x);
            }
            out.push(b']');
        }
        Value::Object(m) => write_jcs_map(out, m),
        other => write_value(out, other),
    }
}

/// UTF-16 code unit order (the order of canonical JSON keys), which isn't `str` order for non-BMP characters.
pub(crate) fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// JSON deep equality with numbers compared by value.
pub(crate) fn json_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(a, b)| json_eq(a, b))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|w| json_eq(v, w)))
        }
        _ => a == b,
    }
}

/// An object as JCS.
pub(crate) fn write_jcs_map(out: &mut Vec<u8>, m: &serde_json::Map<String, Value>) {
    let mut keys: Vec<&String> = m.keys().collect();
    keys.sort_by(|a, b| utf16_cmp(a, b));
    out.push(b'{');
    for (i, k) in keys.into_iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        write_str(out, k);
        out.push(b':');
        write_jcs(out, &m[k]);
    }
    out.push(b'}');
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_up_to_256_levels() {
        let nested = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n));
        assert!(parse::<Value>(nested(256).as_bytes()).is_ok());
        assert!(parse::<Value>(nested(257).as_bytes()).is_err());
        // Brackets in a string, after an escaped quote too, and lists side by side don't nest.
        let flat = format!(r#"["{0}\"{0}",{1}[]]"#, "[".repeat(300), "[],".repeat(300));
        assert!(parse::<Value>(flat.as_bytes()).is_ok());
        for bad in ["[] []", "[\"", "[\"\\", "]", ""] {
            assert!(parse::<Value>(bad.as_bytes()).is_err(), "{bad}");
        }
    }

    #[test]
    fn numbers_match_ecmascript() {
        for (x, s) in [
            (1600.0, "1600"),
            (0.1, "0.1"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (1.5e-7, "1.5e-7"),
            (0.000001, "0.000001"),
            (123.456, "123.456"),
            (-2.5, "-2.5"),
            (-0.0, "0"),
            (5e-324, "5e-324"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
        ] {
            assert_eq!(es_number(x), s, "{x}");
        }
    }

    #[test]
    fn strings_escape_like_json_stringify() {
        // serde_json escapes the same characters, with the same short forms.
        let mut cases: Vec<String> = (0u8..0x80).map(|b| (b as char).to_string()).collect();
        cases.extend(
            [
                "",
                "plain ascii text",
                "é€😀\u{2028}\u{e000}",
                "\"quoted\" \\ back",
            ]
            .map(String::from),
        );
        for pad in 0..17 {
            for c in [
                "\"", "\\", "\n", "\u{1}", "\u{1f}", " ", "\u{7f}", "é", "😀",
            ] {
                cases.push(format!("{}{c}{}", "x".repeat(pad), "y".repeat(17 - pad)));
            }
        }
        for s in cases {
            let mut out = Vec::new();
            write_str(&mut out, &s);
            assert_eq!(
                String::from_utf8(out).unwrap(),
                serde_json::to_string(&s).unwrap(),
                "{s:?}"
            );
        }
    }

    #[test]
    fn jcs_sorts_by_utf16_and_escapes_like_json_stringify() {
        let v = json!({ "b": 1, "a": [1e21, 0.1, "é\u{1}\n"], "€": 1, "😀": 2, "A": null, "\u{e000}": 3 });
        assert_eq!(
            jcs(&v),
            "{\"A\":null,\"a\":[1e+21,0.1,\"é\\u0001\\n\"],\"b\":1,\"€\":1,\"😀\":2,\"\u{e000}\":3}"
        );
    }
}
