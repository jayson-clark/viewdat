//! Small helpers shared by the modules: a poison-tolerant lock, a random number,
//! unpadded base64url, and percent-decoding.

use std::borrow::Cow;
use std::sync::{Mutex, MutexGuard};

/// Locks `m`, ignoring poisoning: the data these locks guard stays consistent
/// across a panicking handler (every critical section is a few plain writes).
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A random number in [0, 1).
pub(crate) fn random_unit() -> f64 {
    let mut b = [0u8; 4];
    let n = getrandom::fill(&mut b).map_or(0, |_| u32::from_le_bytes(b));
    n as f64 / (u32::MAX as f64 + 1.0)
}

/// `s`, cut off after `most` characters.
pub(crate) fn cut(s: &str, most: usize) -> Cow<'_, str> {
    match s.char_indices().nth(most) {
        Some((end, _)) => format!("{}…", &s[..end]).into(),
        None => s.into(),
    }
}

/// A string from a client in a log line: quoted, on one line, and cut, so it can't pass for another entry or fill the
/// log.
pub(crate) fn quoted(s: &str) -> String {
    let mut out = String::new();
    for c in crate::stream::json_str(&cut(s, 200)).chars() {
        // Line breaks and control characters that JSON leaves as they are.
        if matches!(c, '\u{7f}'..='\u{9f}' | '\u{2028}' | '\u{2029}') {
            out.push_str(&format!("\\u{:04x}", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

// ── base64url (RFC 4648 §5, no padding) ─────────────────────────────────────

pub(crate) const B64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Decode table: the 6-bit value of each byte, `INVALID` for a byte outside the alphabet.
const INVALID: u8 = 0xFF;
const B64_DECODE: [u8; 256] = {
    let mut t = [INVALID; 256];
    let mut i = 0;
    while i < 64 {
        t[B64_ALPHABET[i] as usize] = i as u8;
        i += 1;
    }
    t
};

/// Whether `c` is in the base64url alphabet.
pub(crate) fn is_b64url(c: u8) -> bool {
    B64_DECODE[c as usize] != INVALID
}

/// Appends the unpadded base64url of `bytes`.
pub(crate) fn b64_encode_into(out: &mut String, bytes: &[u8]) {
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16
            | (*chunk.get(1).unwrap_or(&0) as u32) << 8
            | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..=chunk.len() {
            out.push(B64_ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
}

/// Decodes unpadded base64url; `None` for a byte outside the alphabet or an impossible length.
pub(crate) fn b64_decode(s: &str) -> Option<Vec<u8>> {
    if s.len() % 4 == 1 {
        return None;
    }
    let (mut out, mut acc, mut bits) = (Vec::with_capacity(s.len() * 3 / 4), 0u32, 0);
    for c in s.bytes() {
        let v = B64_DECODE[c as usize];
        if v == INVALID {
            return None;
        }
        acc = acc << 6 | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

// ── Percent-decoding ────────────────────────────────────────────────────────

fn hex(c: u8) -> Option<u8> {
    (c as char).to_digit(16).map(|d| d as u8)
}

/// Decodes `%XX` escapes (and, with `plus`, `+` as a space): an invalid escape is kept as written,
/// invalid UTF-8 is replaced.
pub(crate) fn decode(s: &str, plus: bool) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c == b'%'
            && i + 2 < b.len()
            && let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2]))
        {
            out.push(h * 16 + l);
            i += 3;
            continue;
        }
        out.push(if plus && c == b'+' { b' ' } else { c });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Decodes `%XX` escapes (invalid UTF-8 is replaced).
pub(crate) fn percent_decode(s: &str) -> String {
    decode(s, false)
}

/// Strict percent-decoding (`decodeURIComponent`): `None` for a bad escape or invalid UTF-8.
pub(crate) fn percent_decode_strict(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let (h, l) = (hex(*b.get(i + 1)?)?, hex(*b.get(i + 2)?)?);
            out.push(h * 16 + l);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Percent-encodes like `encodeURIComponent`.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_round_trips() {
        for n in 0..20 {
            let bytes: Vec<u8> = (0..n).map(|i| (i * 37 + 11) as u8).collect();
            let mut s = String::new();
            b64_encode_into(&mut s, &bytes);
            assert_eq!(b64_decode(&s).unwrap(), bytes);
        }
        assert!(b64_decode("a").is_none() && b64_decode("a+").is_none());
    }

    #[test]
    fn quotes_what_clients_send() {
        assert_eq!(quoted("a \"b\" é"), r#""a \"b\" é""#);
        assert_eq!(quoted("a\nb\u{9b}\u{2028}"), r#""a\nb\u009b\u2028""#);
        assert_eq!(
            quoted(&"é".repeat(201)),
            format!("\"{}…\"", "é".repeat(200))
        );
    }

    #[test]
    fn percent_decoding() {
        assert_eq!(percent_decode("caf%C3%A9"), "café");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz%41"), "%zzA");
        assert_eq!(decode("a+b%20c", true), "a b c");
        assert_eq!(percent_decode_strict("a%2Cb").as_deref(), Some("a,b"));
        assert_eq!(percent_decode_strict("bad%zz"), None);
        assert_eq!(percent_decode_strict("%ff"), None);
        assert_eq!(percent_decode_strict("a%4"), None);
    }
}
