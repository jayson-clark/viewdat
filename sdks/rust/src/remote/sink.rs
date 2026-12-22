//! What a request's remote sections add to its response (sections §8.1): state, channels, caching, and the ids they show.

use crate::app::{Dimension, ViewHeaders};
use crate::document::Document;
use crate::ops::Op;
use crate::value::Object;
use std::collections::HashSet;
use std::sync::{Arc, Mutex, MutexGuard};
#[cfg(feature = "remote")]
use {
    super::rewrite::{Size, check_channels},
    crate::error::Result,
    http::header::{CACHE_CONTROL, HeaderMap, HeaderValue, VARY},
};

/// Collected while sections render; merged into the response once they have.
#[derive(Default)]
pub(crate) struct Sink {
    state: Object,
    channels: Vec<String>,
    no_store: bool,
    /// The smallest `max-age` of the platform answers; 0 for `no-cache` or none. `None` until one was loaded.
    max_age: Option<u64>,
    varies: Vec<Dimension>,
    /// What the platform answers loaded so far come to.
    #[cfg(feature = "remote")]
    size: Size,
    /// The remote ids that sections of this response show, so one platform view can't collide with another.
    ids: HashSet<String>,
}

/// A request's sink, shared by every context made from the request's (cheap to clone). Only apps with remotes
/// make one.
#[derive(Clone, Default)]
pub(crate) struct SinkRef(Arc<Mutex<Sink>>);

impl SinkRef {
    fn lock(&self) -> MutexGuard<'_, Sink> {
        crate::util::lock(&self.0)
    }

    /// Takes the state and channels the sink holds, so each goes into the response once.
    fn take(&self) -> (Object, Vec<String>) {
        let mut s = self.lock();
        (
            std::mem::take(&mut s.state),
            std::mem::take(&mut s.channels),
        )
    }

    /// Appends what the sink holds to the ops of an event answer, a channel render, or a deferred part: its
    /// state, then its channels.
    pub(crate) fn push_ops(&self, ops: &mut Vec<Op>) {
        let (state, channels) = self.take();
        if !state.is_empty() {
            ops.push(Op::SetState { values: state });
        }
        ops.extend(
            channels
                .into_iter()
                .map(|channel| Op::Subscribe { channel }),
        );
    }

    /// What the platform answers loaded so far vary on, as dimension bits: their `Vary` and `private`. An answer for
    /// one visitor (`private` or `no-store`) is rendered per subscriber (sections §8.1), guests too: the platform may
    /// tell visitors apart that have no user here.
    pub(crate) fn varies_bits(&self) -> u8 {
        let s = self.lock();
        let bits = s
            .varies
            .iter()
            .fold(0, |b, d| b | crate::expand::dimension_bit(*d));
        let user = crate::expand::dimension_bit(Dimension::User);
        if s.no_store || bits & user != 0 {
            bits | user | crate::expand::GUEST_BIT
        } else {
            bits
        }
    }

    /// The remote ids the response shows ([`ids`](super::ids)).
    pub(crate) fn with_ids<R>(&self, f: impl FnOnce(&mut HashSet<String>) -> R) -> R {
        f(&mut self.lock().ids)
    }

    /// Merges the sink's state and channels into a document (the document's own keys win).
    pub(crate) fn merge_into(&self, doc: &mut Document) {
        let (mut state, channels) = self.take();
        if !state.is_empty() {
            state.extend(std::mem::take(&mut doc.state));
            doc.state = state;
        }
        for c in channels {
            if !doc.channels.contains(&c) {
                doc.channels.push(c);
            }
        }
    }

    /// A view's `Vary` and `Cache-Control` once its remote sections have rendered: no more shareable than what
    /// they loaded. `None` when no remote section loaded anything.
    pub(crate) fn headers(
        &self,
        varies: Option<&[Dimension]>,
        cache: Option<&str>,
    ) -> Option<ViewHeaders> {
        let s = self.lock();
        if s.max_age.is_none() && !s.no_store && s.varies.is_empty() {
            return None;
        }
        let varies = varies.map(|v| {
            let mut all = v.to_vec();
            for d in &s.varies {
                if !all.contains(d) {
                    all.push(*d);
                }
            }
            all
        });
        let cache = merged_cache(cache, s.no_store, s.max_age);
        Some(crate::http::view_headers(
            varies.as_deref(),
            cache.as_deref(),
        ))
    }
}

/// What a platform's answer adds.
#[cfg(feature = "remote")]
impl SinkRef {
    /// The response varies on `d`.
    pub(super) fn vary(&self, d: Dimension) {
        let mut s = self.lock();
        if !s.varies.contains(&d) {
            s.varies.push(d);
        }
    }

    /// Adds a view's state and channels. One that is too much for the response is refused before anything of it is
    /// kept, which leaves the page's other sections their room.
    pub(super) fn add(&self, state: Object, channels: Vec<String>, size: Size) -> Result<()> {
        let mut s = self.lock();
        let size = Size {
            nodes: s.size.nodes + size.nodes,
            bytes: s.size.bytes + size.bytes,
        };
        size.check()?;
        let channels: Vec<String> = {
            // At most `MAX_CHANNELS` each.
            let new = channels.into_iter().filter(|c| !s.channels.contains(c));
            s.channels.iter().cloned().chain(new).collect()
        };
        check_channels(channels.iter().map(String::as_str))?;
        s.size = size;
        s.channels = channels;
        for (k, v) in state {
            s.state.entry(k).or_insert(v);
        }
        Ok(())
    }

    /// Folds a platform answer's caching in: no more shareable than the platform's answer to the
    /// headers `sent`.
    pub(super) fn note_caching(&self, headers: &HeaderMap, sent: &HeaderMap) {
        // `HeaderValue::to_str` refuses a value with a character outside ASCII, and with it what the rest says.
        let lossy = |v: &HeaderValue| String::from_utf8_lossy(v.as_bytes()).into_owned();
        // Repeated headers are one list (RFC 9110 §5.3).
        let cc = headers
            .get_all(CACHE_CONTROL)
            .iter()
            .map(lossy)
            .collect::<Vec<_>>()
            .join(",")
            .to_ascii_lowercase();
        let directives: Vec<&str> = cc.split(',').map(str::trim).collect();
        // A directive's name, before any `=` (`private="set-cookie"` is `private`).
        let has = |name: &str| {
            directives
                .iter()
                .any(|d| d.split('=').next().is_some_and(|n| n.trim() == name))
        };
        let mut s = self.lock();
        if has("no-store") {
            s.no_store = true;
        }
        let mut dims = Vec::new();
        if has("private") {
            dims.push(Dimension::User);
        }
        let max_age = directives.iter().find_map(|d| {
            let n = d.strip_prefix("max-age=")?;
            let digits = &n[..n.bytes().take_while(u8::is_ascii_digit).count()];
            (!digits.is_empty()).then(|| digits.parse::<u64>().unwrap_or(u64::MAX))
        });
        let age = match max_age {
            Some(n) if !has("no-cache") => n,
            _ => 0,
        };
        s.max_age = Some(s.max_age.map_or(age, |m| m.min(age)));
        for v in headers.get_all(VARY) {
            for h in lossy(v).split(',') {
                let h = h.trim().to_ascii_lowercase();
                let d = match h.as_str() {
                    "viewdat-locale" => Dimension::Locale,
                    "viewdat-timezone" => Dimension::Timezone,
                    "viewdat-platform" => Dimension::Platform,
                    "viewdat-catalog" => Dimension::Catalog,
                    "authorization" | "cookie" => Dimension::User,
                    // Nothing the host could name covers it.
                    "*" => {
                        s.no_store = true;
                        continue;
                    }
                    // Every response of the host's varies on the protocol itself.
                    "viewdat-protocol" => continue,
                    name if sent.contains_key(name) => Dimension::User,
                    _ => continue,
                };
                dims.push(d);
            }
        }
        for d in dims {
            if !s.varies.contains(&d) {
                s.varies.push(d);
            }
        }
    }
}

/// The host's `Cache-Control` after its remote sections (sections §8.1): `no-store` if a platform answer was,
/// the view's own default when one must be revalidated every time, else each `max-age` and `s-maxage` capped.
fn merged_cache(cache: Option<&str>, no_store: bool, limit: Option<u64>) -> Option<String> {
    static AGE: std::sync::LazyLock<fancy_regex::Regex> = std::sync::LazyLock::new(|| {
        fancy_regex::Regex::new(r"(?i)\b(s-maxage|max-age)=(\d+)").expect("a valid regex")
    });
    if no_store {
        return Some("no-store".into());
    }
    let cache = cache?;
    // Without an answer (the visitor's app doesn't have the part), there is nothing to cap it by.
    let Some(limit) = limit else {
        return Some(cache.to_owned());
    };
    if limit == 0 {
        // The platform's answer is revalidated every time: so is the host's.
        return None;
    }
    Some(
        AGE.replace_all(cache, |c: &fancy_regex::Captures<'_, str>| {
            let n = c[2].parse::<u64>().unwrap_or(u64::MAX);
            format!("{}={}", &c[1], n.min(limit))
        })
        .into_owned(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_the_cache_by_the_platforms() {
        assert_eq!(
            merged_cache(Some("public, max-age=300, s-maxage=600"), false, Some(60)).as_deref(),
            Some("public, max-age=60, s-maxage=60")
        );
        assert_eq!(
            merged_cache(Some("max-age=30"), false, Some(60)).as_deref(),
            Some("max-age=30")
        );
        assert_eq!(merged_cache(Some("max-age=300"), false, Some(0)), None);
        assert_eq!(
            merged_cache(None, true, Some(60)).as_deref(),
            Some("no-store")
        );
        assert_eq!(merged_cache(None, false, Some(60)), None);
    }

    #[test]
    #[cfg(feature = "remote")]
    fn notes_the_platforms_caching() {
        let sink = SinkRef::default();
        let mut h = HeaderMap::new();
        h.insert(
            CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=60"),
        );
        h.insert(
            VARY,
            HeaderValue::from_static("Viewdat-Locale, Authorization, Accept"),
        );
        sink.note_caching(&h, &HeaderMap::new());
        {
            let s = sink.lock();
            assert_eq!(s.max_age, Some(60));
            assert_eq!(s.varies, vec![Dimension::User, Dimension::Locale]);
        }
        // A directive with a value is still that directive; a no-store answer makes a channel render per subscriber.
        let sink = SinkRef::default();
        let mut h = HeaderMap::new();
        h.insert(
            CACHE_CONTROL,
            HeaderValue::from_static("private=\"set-cookie\", max-age=60"),
        );
        sink.note_caching(&h, &HeaderMap::new());
        assert_eq!(sink.lock().varies, vec![Dimension::User]);
        let sink = SinkRef::default();
        h.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        sink.note_caching(&h, &HeaderMap::new());
        assert_eq!(
            sink.varies_bits(),
            crate::expand::dimension_bit(Dimension::User) | crate::expand::GUEST_BIT
        );
    }
}
