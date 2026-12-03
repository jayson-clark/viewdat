//! Path routing for views: `/p/:slug` patterns matched without allocating
//! until a route matches.

use crate::util::percent_decode;
use std::borrow::Cow;
use std::sync::Arc;

/// The path params a route captured: names from the pattern, values percent-decoded.
pub(crate) type PathParams = Vec<(Arc<str>, String)>;

pub(crate) struct RoutePattern<T> {
    pub(crate) pattern: String,
    segments: Vec<Seg>,
    pub(crate) value: T,
}

enum Seg {
    Lit(String),
    Param(Arc<str>),
}

/// A request segment as the pattern compares it. Patterns are written decoded (`/café`), and a
/// request may spell a segment with escapes (`/caf%C3%A9`).
fn decoded(p: &str) -> Cow<'_, str> {
    if p.contains('%') {
        Cow::Owned(percent_decode(p))
    } else {
        Cow::Borrowed(p)
    }
}

/// A path without its trailing slash (except the root).
fn trimmed(path: &str) -> &str {
    if path.len() > 1 {
        path.strip_suffix('/').unwrap_or(path)
    } else {
        path
    }
}

impl<T> RoutePattern<T> {
    pub(crate) fn new(pattern: &str, value: T) -> RoutePattern<T> {
        assert!(
            pattern.starts_with('/'),
            "viewdat: route \"{pattern}\" must start with \"/\""
        );
        let segments = pattern
            .split('/')
            .map(|s| match s.strip_prefix(':') {
                Some(name) => Seg::Param(Arc::from(name)),
                None => Seg::Lit(s.to_owned()),
            })
            .collect();
        RoutePattern {
            pattern: pattern.to_owned(),
            segments,
            value,
        }
    }

    /// Whether both patterns have the same shape: equal literals, params anywhere in the same places
    /// (their names don't matter).
    pub(crate) fn same_shape<U>(&self, other: &RoutePattern<U>) -> bool {
        self.segments.len() == other.segments.len()
            && self
                .segments
                .iter()
                .zip(&other.segments)
                .all(|(a, b)| match (a, b) {
                    (Seg::Lit(a), Seg::Lit(b)) => a == b,
                    (Seg::Param(_), Seg::Param(_)) => true,
                    _ => false,
                })
    }

    /// Orders by specificity: segment by segment, a literal comes before a param. Patterns of different lengths never
    /// match the same path, but they have an order too, as a sorted list needs one.
    fn specificity<U>(&self, other: &RoutePattern<U>) -> std::cmp::Ordering {
        let param = |s: &Seg| matches!(s, Seg::Param(_));
        let params = |segments: &[Seg]| segments.iter().map(param).collect::<Vec<_>>();
        (self.segments.len().cmp(&other.segments.len()))
            .then_with(|| params(&self.segments).cmp(&params(&other.segments)))
    }

    /// Whether `path` matches. Allocates nothing unless a literal segment has escapes to decode.
    pub(crate) fn is_match(&self, path: &str) -> bool {
        let mut parts = trimmed(path).split('/');
        for seg in &self.segments {
            let Some(p) = parts.next() else {
                return false;
            };
            match seg {
                Seg::Lit(l) if *l == *decoded(p) => {}
                Seg::Lit(_) => return false,
                // An escape decodes to at least one byte, so only an empty segment is empty.
                Seg::Param(_) if p.is_empty() => return false,
                Seg::Param(_) => {}
            }
        }
        parts.next().is_none()
    }

    /// The params of a path that [`is_match`](RoutePattern::is_match)ed (owned values, built only now).
    pub(crate) fn params(&self, path: &str) -> PathParams {
        let parts = trimmed(path).split('/');
        self.segments
            .iter()
            .zip(parts)
            .filter_map(|(seg, p)| match seg {
                Seg::Param(name) => Some((name.clone(), decoded(p).into_owned())),
                Seg::Lit(_) => None,
            })
            .collect()
    }
}

/// Adds a route after those at least as specific, so [`find`] returns the most specific match
/// whatever the registration order (http.md §1).
pub(crate) fn insert<T>(routes: &mut Vec<RoutePattern<T>>, route: RoutePattern<T>) {
    let at = routes.partition_point(|r| r.specificity(&route).is_le());
    routes.insert(at, route);
}

/// The first route matching `path`, and its params.
pub(crate) fn find<'a, T>(
    routes: &'a [RoutePattern<T>],
    path: &str,
) -> Option<(&'a T, PathParams)> {
    let r = routes.iter().find(|r| r.is_match(path))?;
    Some((&r.value, r.params(path)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_most_specific_route_wins_whatever_the_order() {
        let patterns = [
            "/:a", "/:a/:b", "/x/:b", "/:a/y", "/x/y", "/x/:b/z", "/:a/y/z",
        ];
        // Every order: `n` picks one of the patterns left, again and again.
        for mut n in 0..(1..=patterns.len()).product() {
            let mut left = patterns.to_vec();
            let mut routes = Vec::new();
            while !left.is_empty() {
                let p = left.remove(n % left.len());
                n /= left.len() + 1;
                insert(&mut routes, RoutePattern::new(p, p));
            }
            let found = |path| *find(&routes, path).unwrap().0;
            assert_eq!(found("/x/y"), "/x/y");
            assert_eq!(found("/x/q"), "/x/:b");
            assert_eq!(found("/q/y"), "/:a/y");
            assert_eq!(found("/x/y/z"), "/x/:b/z");
        }
    }

    #[test]
    fn matches_literals_params_escapes_and_trailing_slashes() {
        let r = RoutePattern::new("/p/:slug", ());
        assert!(r.is_match("/p/a") && r.is_match("/p/a/"));
        assert!(!r.is_match("/p") && !r.is_match("/p/") && !r.is_match("/p/a/b"));
        assert_eq!(r.params("/p/caf%C3%A9")[0].1, "café");
        assert!(RoutePattern::new("/café", ()).is_match("/caf%C3%A9"));
        assert!(RoutePattern::new("/", ()).is_match("/"));
    }
}
