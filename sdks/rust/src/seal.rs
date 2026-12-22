//! Sealed args (protocol §7.3.1): `sealed = "<kid>.<payload>.<mac>"`, where `payload` is the
//! base64url of the JSON `{"e": event, "a": args, "p": path}` and `mac` is the base64url of
//! HMAC-SHA256 over `"<kid>.<payload>"`. A seal makes the args tamper-proof, not secret.

use crate::util::{b64_decode, b64_encode_into, is_b64url, percent_decode_strict};
use crate::value::Object;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::Sha256;

/// The rule for a seal key (protocol §7.3.1) and a publish key (sections §8.4): a `kid` of 1 to 32 characters from
/// `A-Za-z0-9_-`, and a secret of at least 32 bytes (UTF-8). `what` is the kind of key the message names. The message
/// never has the secret, nor a malformed `kid`, which may be the secret in the wrong place.
pub(crate) fn check_key(what: &str, kid: &str, secret: &str) -> Result<(), String> {
    if !(1..=32).contains(&kid.len()) || !kid.bytes().all(is_b64url) {
        return Err(format!(
            "a {what} id must be 1 to 32 characters from A-Za-z0-9_-"
        ));
    }
    if secret.len() < 32 {
        return Err(format!(
            "the secret of {what} {kid:?} must be at least 32 bytes (for example the base64 of 32 random bytes)"
        ));
    }
    Ok(())
}

/// [`check_key`] for each of `keys`, none of which may have the `kid` of another.
pub(crate) fn check_keys(what: &str, keys: &[(String, String)]) -> Result<(), String> {
    for (i, (kid, secret)) in keys.iter().enumerate() {
        check_key(what, kid, secret)?;
        if keys[..i].iter().any(|(k, _)| k == kid) {
            return Err(format!("{what} id {kid:?} is listed twice"));
        }
    }
    Ok(())
}

struct Key {
    kid: String,
    secret: Vec<u8>,
}

/// The app's ordered seal keys: the first seals, every key opens.
pub(crate) struct Keys(Vec<Key>);

impl Keys {
    /// Validates the keys: at least one, each as [`check_keys`] says.
    pub(crate) fn new(keys: Vec<(String, String)>) -> Result<Keys, String> {
        if keys.is_empty() {
            return Err("seal_keys needs at least one key".into());
        }
        check_keys("seal key", &keys)?;
        let keys = keys.into_iter().map(|(kid, secret)| Key {
            kid,
            secret: secret.into_bytes(),
        });
        Ok(Keys(keys.collect()))
    }

    /// The `sealed` string for an action's event and args (`{}` when absent) on `path` (the routed path), made with the first key.
    pub(crate) fn seal(&self, event: &str, args: Option<&Object>, path: &str) -> String {
        let a = args.cloned().unwrap_or_default();
        let payload = format!(
            "{{\"e\":{},\"a\":{},\"p\":{}}}",
            Value::from(event),
            Value::Object(a),
            Value::from(path)
        );
        let first = &self.0[0];
        let mut s = format!("{}.", first.kid);
        b64_encode_into(&mut s, payload.as_bytes());
        let m = mac(&first.secret, s.as_bytes());
        s.push('.');
        b64_encode_into(&mut s, &m);
        s
    }

    /// The args inside `sealed` when it is genuine (the MAC is compared in constant time) and made for this
    /// event and routed path.
    pub(crate) fn open(&self, sealed: &str, event: &str, path: &str) -> Option<Value> {
        let (head, given) = sealed.rsplit_once('.')?;
        let (kid, payload) = head.split_once('.')?;
        if given.len() != 43 || !given.bytes().all(is_b64url) || payload.contains('.') {
            return None;
        }
        let key = self.0.iter().find(|k| k.kid == kid)?;
        let mut want = String::with_capacity(43);
        b64_encode_into(&mut want, &mac(&key.secret, head.as_bytes()));
        if !constant_time_eq(want.as_bytes(), given.as_bytes()) {
            return None;
        }
        let p: Value = serde_json::from_slice(&b64_decode(payload)?).ok()?;
        let p = p.as_object()?;
        (p.get("e")?.as_str()? == event && p.get("p")?.as_str()? == path)
            .then(|| p.get("a").filter(|a| a.is_object()).cloned())?
    }
}

pub(crate) fn mac(secret: &[u8], input: &[u8]) -> [u8; 32] {
    let mut m =
        <Hmac<Sha256> as KeyInit>::new_from_slice(secret).expect("HMAC takes any key length");
    m.update(input);
    m.finalize().into_bytes().into()
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let diff = a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y));
    std::hint::black_box(diff) == 0
}

/// The routed path (protocol §7.3.1): the query removed, percent-decoded as UTF-8 once. `None` when it
/// doesn't start with `/`, has an invalid percent sequence, or the bytes aren't UTF-8.
pub(crate) fn routed_path(path: &str) -> Option<String> {
    let path = path.split('?').next().unwrap_or("");
    percent_decode_strict(path).filter(|p| p.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SECRET: &str = "viewdat-test-secret-0123456789abcdef0123456789";
    const SEALED: &str = "k1.eyJlIjoiY2FydC5yZW1vdmUiLCJhIjp7InNrdSI6IkEiLCJxdHkiOjJ9LCJwIjoiL2NhcnQifQ.EPUN2Mt9rCDDXLSfmDor3Gaw2Oe2lFrG-lh97WGXA-c";

    fn keys() -> Keys {
        Keys::new(vec![("k1".into(), SECRET.into())]).unwrap()
    }

    fn args(v: Value) -> Object {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn the_worked_example() {
        // The reference string opens. (Our own payload lists the args in sorted order, which is allowed:
        // the MAC covers the payload text as written.)
        let a = args(json!({ "sku": "A", "qty": 2 }));
        let own = keys().seal("cart.remove", Some(&a), "/cart");
        assert_eq!(
            keys().open(&own, "cart.remove", "/cart"),
            Some(Value::Object(a))
        );
        assert_eq!(
            keys().open(SEALED, "cart.remove", "/cart"),
            Some(json!({ "sku": "A", "qty": 2 }))
        );
    }

    #[test]
    fn opens_only_for_its_event_and_path() {
        let k = keys();
        assert!(k.open(SEALED, "cart.clear", "/cart").is_none());
        assert!(k.open(SEALED, "cart.remove", "/other").is_none());
        assert!(
            k.open(&SEALED.replace("k1.", "k9."), "cart.remove", "/cart")
                .is_none()
        );
        assert!(
            k.open(&format!("{SEALED}A"), "cart.remove", "/cart")
                .is_none()
        );
        assert!(
            k.open(&SEALED[..SEALED.len() - 1], "cart.remove", "/cart")
                .is_none()
        );
        assert!(k.open("garbage", "cart.remove", "/cart").is_none());
        assert!(k.open("", "cart.remove", "/cart").is_none());
        // A changed payload under the original mac.
        let mac = SEALED.rsplit('.').next().unwrap();
        let mut forged = String::from("k1.");
        crate::util::b64_encode_into(
            &mut forged,
            br#"{"e":"cart.remove","a":{"sku":"B"},"p":"/cart"}"#,
        );
        assert!(
            k.open(&format!("{forged}.{mac}"), "cart.remove", "/cart")
                .is_none()
        );
    }

    #[test]
    fn absent_args_are_sealed_as_an_empty_object_and_any_json_is_kept() {
        let k = keys();
        assert_eq!(
            k.open(&k.seal("a.b", None, "/"), "a.b", "/"),
            Some(json!({}))
        );
        let a =
            args(json!({ "n": 1.5, "é": [null, true, { "$state": "x" }], "s": "a\u{1}\"\\ 😀" }));
        assert_eq!(
            k.open(&k.seal("a.b", Some(&a), "/"), "a.b", "/"),
            Some(Value::Object(a))
        );
    }

    #[test]
    fn the_first_key_seals_and_every_key_opens() {
        let rotated = Keys::new(vec![
            ("k2".into(), format!("{SECRET}2")),
            ("k1".into(), SECRET.into()),
        ])
        .unwrap();
        let s = rotated.seal("a.b", None, "/");
        assert!(s.starts_with("k2."));
        assert!(keys().open(&s, "a.b", "/").is_none());
        assert!(
            rotated
                .open(&keys().seal("a.b", None, "/"), "a.b", "/")
                .is_some()
        );
    }

    #[test]
    fn keys_are_validated() {
        let k = |kid: &str, secret: &str| Keys::new(vec![(kid.into(), secret.into())]);
        assert!(Keys::new(vec![]).is_err());
        assert!(k("", SECRET).is_err() && k("a.b", SECRET).is_err());
        assert!(k(&"x".repeat(33), SECRET).is_err() && k("k1", "short").is_err());
        assert!(
            Keys::new(vec![
                ("k1".into(), SECRET.into()),
                ("k1".into(), SECRET.into())
            ])
            .is_err()
        );
        assert!(k("k_1-A", SECRET).is_ok());
    }

    #[test]
    fn routed_paths() {
        assert_eq!(routed_path("/caf%C3%A9?x=1").as_deref(), Some("/café"));
        assert_eq!(routed_path("/café").as_deref(), Some("/café"));
        assert_eq!(routed_path("/a%2520b").as_deref(), Some("/a%20b"));
        assert_eq!(routed_path("/").as_deref(), Some("/"));
        for p in ["/50%", "/%C3", "/%FF", "a/b", "", "/%zz"] {
            assert!(routed_path(p).is_none(), "{p}");
        }
    }
}
