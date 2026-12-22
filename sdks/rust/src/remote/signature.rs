//! The signature of a forwarded batch (sections §8.4).

use crate::seal::check_key;
use std::time::{SystemTime, UNIX_EPOCH};

/// A forwarded batch's signature is accepted within this many seconds of the host's clock (sections §8.4).
const SIGNATURE_WINDOW_S: u64 = 300;

/// What the keys of batches are called in an error.
pub(super) const PUBLISH_KEY: &str = "publish key";

fn unix_seconds(t: SystemTime) -> i64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs() as i64,
        Err(e) => -(e.duration().as_secs() as i64),
    }
}

fn hmac_b64(secret: &str, t: i64, body: &[u8]) -> String {
    let mut input = format!("{t}.").into_bytes();
    input.extend_from_slice(body);
    let mut out = String::with_capacity(43);
    crate::util::b64_encode_into(&mut out, &crate::seal::mac(secret.as_bytes(), &input));
    out
}

/// `Viewdat-Signature` for a forwarded batch (sections §8.4): `t=<unix seconds>,k=<kid>,v1=<base64url
/// HMAC-SHA256 of "t.body">`, made at time `at`.
///
/// # Panics
/// On a `kid` that isn't 1 to 32 characters from `A-Za-z0-9_-`, or a secret under 32 bytes.
pub fn sign_batch(body: &[u8], kid: &str, secret: &str, at: SystemTime) -> String {
    if let Err(e) = check_key(PUBLISH_KEY, kid, secret) {
        panic!("viewdat: {e}");
    }
    let t = unix_seconds(at);
    format!("t={t},k={kid},v1={}", hmac_b64(secret, t, body))
}

/// Whether `header` (a `Viewdat-Signature`) signs `body` with one of `keys` (`(kid, secret)` pairs), made within
/// 300 seconds of `now` (sections §8.4). A key with a malformed `kid` or a secret under 32 bytes signs nothing.
pub fn verify_signature<K: AsRef<str>, S: AsRef<str>>(
    header: Option<&str>,
    body: &[u8],
    keys: &[(K, S)],
    now: SystemTime,
) -> bool {
    let Some(header) = header else {
        return false;
    };
    let (mut t, mut kid, mut v1) = (None, None, None);
    for part in header.split(',') {
        if let Some((k, v)) = part.trim().split_once('=') {
            match k {
                "t" => t = Some(v),
                "k" => kid = Some(v),
                "v1" => v1 = Some(v),
                _ => {}
            }
        }
    }
    let (Some(t), Some(kid), Some(v1)) = (t, kid, v1) else {
        return false;
    };
    let Ok(t) = t.parse::<i64>() else {
        return false;
    };
    let Some((_, secret)) = keys.iter().find(|(k, _)| k.as_ref() == kid) else {
        return false;
    };
    if check_key(PUBLISH_KEY, kid, secret.as_ref()).is_err() {
        return false;
    }
    if unix_seconds(now).abs_diff(t) > SIGNATURE_WINDOW_S {
        return false;
    }
    let want = hmac_b64(secret.as_ref(), t, body);
    crate::seal::constant_time_eq(want.as_bytes(), v1.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn signs_and_verifies_batches() {
        let key = [("k1", "remote-test-secret-0123456789abcdef0123456789")];
        let at = UNIX_EPOCH + Duration::from_secs(1_766_000_000);
        let later = at + Duration::from_secs(100);
        let sig = sign_batch(b"{}", key[0].0, key[0].1, at);
        assert!(sig.starts_with("t=1766000000,k=k1,v1="));
        assert!(verify_signature(Some(&sig), b"{}", &key, later));
        assert!(!verify_signature(Some(&sig), b"{ }", &key, later));
        assert!(!verify_signature(
            Some(&sig),
            b"{}",
            &[("k2", key[0].1)],
            later
        ));
        assert!(!verify_signature(
            Some(&sig),
            b"{}",
            &key,
            at + Duration::from_secs(301)
        ));
        assert!(!verify_signature(None, b"{}", &key, later));
        // A time as far from now as an i64 goes is refused, not an overflow.
        for t in [i64::MIN, i64::MAX] {
            let header = format!("t={t},k=k1,v1=AAAA");
            assert!(!verify_signature(Some(&header), b"{}", &key, later));
        }
    }

    #[test]
    fn a_key_that_breaks_the_rule_never_signs_or_verifies() {
        let at = UNIX_EPOCH + Duration::from_secs(1_766_000_000);
        let secret = "remote-test-secret-0123456789abcdef0123456789";
        let verifies = |kid: &str, secret: &str| {
            let sig = format!(
                "t=1766000000,k={kid},v1={}",
                hmac_b64(secret, 1_766_000_000, b"{}")
            );
            verify_signature(Some(&sig), b"{}", &[(kid, secret)], at)
        };
        let two_byte = "é".repeat(16);
        assert!(verifies("k1", secret) && verifies("k1", &two_byte));
        for (kid, secret) in [
            ("k1", ""),
            ("k1", &secret[..31]),
            ("", secret),
            ("a.b", secret),
            (&"x".repeat(33), secret),
        ] {
            assert!(!verifies(kid, secret), "{kid:?} {secret:?}");
            assert!(
                std::panic::catch_unwind(|| sign_batch(b"{}", kid, secret, at)).is_err(),
                "{kid:?} {secret:?}"
            );
        }
    }
}
