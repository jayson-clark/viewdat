//! Path routing for views: `/p/:slug` patterns, and a last rest segment (`/docs/:path*`), matched
//! without allocating until a route matches.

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
    /// `:name*`: zero or more remaining segments (the last segment only).
    Rest(Arc<str>),
}

impl Seg {
    /// 0 for a literal, 1 for a param, 2 for a rest segment: the most specific sorts first.
    fn kind(&self) -> u8 {
        match self {
            Seg::Lit(_) => 0,
            Seg::Param(_) => 1,
            Seg::Rest(_) => 2,
        }
    }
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
        let segments: Vec<Seg> = trimmed(pattern)
            .split('/')
            .map(|s| match s.strip_prefix(':') {
                Some(name) => match name.strip_suffix('*') {
                    Some(name) => Seg::Rest(Arc::from(name)),
                    None => Seg::Param(Arc::from(name)),
                },
                None => Seg::Lit(s.to_owned()),
            })
            .collect();
        let last = segments.len() - 1;
        assert!(
            !segments[..last].iter().any(|s| matches!(s, Seg::Rest(_))),
            "viewdat: route \"{pattern}\": a rest segment must be the last"
        );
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
                    (Seg::Param(_), Seg::Param(_)) | (Seg::Rest(_), Seg::Rest(_)) => true,
                    _ => false,
                })
    }

    /// Orders by specificity: segment by segment, a literal comes before a param, which comes before a rest
    /// segment; the first differing segment decides (http.md §1), and a prefix comes first.
    fn specificity<U>(&self, other: &RoutePattern<U>) -> std::cmp::Ordering {
        let kinds = |segments: &[Seg]| segments.iter().map(Seg::kind).collect::<Vec<_>>();
        kinds(&self.segments).cmp(&kinds(&other.segments))
    }

    /// The segments of `path`, the first empty. The root is no segments past it for a pattern with a rest segment,
    /// so `/:path*` matches `/` with an empty rest.
    fn split<'p>(&self, path: &'p str) -> std::str::Split<'p, char> {
        let path = trimmed(path);
        let rest = matches!(self.segments.last(), Some(Seg::Rest(_)));
        if rest && path == "/" { "" } else { path }.split('/')
    }

    /// Whether `path` matches. Allocates nothing unless a literal segment has escapes to decode.
    pub(crate) fn is_match(&self, path: &str) -> bool {
        let mut parts = self.split(path);
        for seg in &self.segments {
            if let Seg::Rest(_) = seg {
                // Zero or more segments, none empty and none an encoded `/`.
                return parts.all(|p| !p.is_empty() && !decoded(p).contains('/'));
            }
            let Some(p) = parts.next() else {
                return false;
            };
            match seg {
                Seg::Lit(l) if *l == *decoded(p) => {}
                Seg::Lit(_) => return false,
                // An escape decodes to at least one byte, so only an empty segment is empty.
                Seg::Param(_) if p.is_empty() => return false,
                Seg::Param(_) | Seg::Rest(_) => {}
            }
        }
        parts.next().is_none()
    }

    /// The params of a path that [`is_match`](RoutePattern::is_match)ed (owned values, built only now).
    pub(crate) fn params(&self, path: &str) -> PathParams {
        let mut parts = self.split(path);
        let mut out = PathParams::new();
        for seg in &self.segments {
            match seg {
                Seg::Lit(_) => {
                    parts.next();
                }
                Seg::Param(name) => {
                    out.push((
                        name.clone(),
                        decoded(parts.next().unwrap_or("")).into_owned(),
                    ));
                }
                Seg::Rest(name) => {
                    let rest: Vec<_> = parts.by_ref().map(decoded).collect();
                    out.push((name.clone(), rest.join("/")));
                }
            }
        }
        out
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

    #[test]
    #[should_panic(expected = "must be the last")]
    fn a_rest_segment_must_be_last() {
        RoutePattern::new("/docs/:path*/edit", ());
    }

    #[test]
    fn a_rest_segment_is_least_specific_and_takes_the_rest() {
        let mut routes = Vec::new();
        for p in ["/:all*", "/docs/:path*", "/docs/:slug", "/docs/intro"] {
            insert(&mut routes, RoutePattern::new(p, p));
        }
        let hit = |path: &str| {
            find(&routes, path)
                .map(|(v, ps)| (*v, ps.into_iter().map(|(_, v)| v).collect::<Vec<_>>()))
        };
        assert_eq!(hit("/docs/intro"), Some(("/docs/intro", vec![])));
        assert_eq!(hit("/docs/a"), Some(("/docs/:slug", vec!["a".into()])));
        assert_eq!(
            hit("/docs/a/b%20c"),
            Some(("/docs/:path*", vec!["a/b c".into()]))
        );
        assert_eq!(hit("/docs"), Some(("/docs/:path*", vec!["".into()])));
        assert_eq!(hit("/"), Some(("/:all*", vec!["".into()])));
        assert_eq!(hit("/x/y"), Some(("/:all*", vec!["x/y".into()])));
        assert_eq!(hit("/docs/a%2Fb/c"), None);
    }
}
