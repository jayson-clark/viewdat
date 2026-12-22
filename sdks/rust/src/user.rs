//! The authenticated user: a stable identity for owner checks and cache keys,
//! plus the concrete type for handlers.

use std::any::Any;
use std::borrow::Cow;

/// What the auth hook returns. Its identity is read with [`Ctx::identity`](crate::Ctx::identity)
/// (the user id for a lookup), and keys the stream's per-user limit, the `user` variant of
/// channel renders, event dedupe, and version-function ETags (http.md §3.1, unless the
/// view's `varies` excludes `user`), so one user's `304` is never answered to another.
///
/// The identity is [`App::identity`](crate::App::identity) when the app sets
/// it, else [`ViewdatUser::id`]. A user with neither (`id` returns `None` and
/// no `identity` option) fails the request with `500 internal` and a logged
/// configuration error, in every mode. A request is anonymous (identity `""`)
/// without an auth hook, or when the hook returns `Option<U>` ([`IntoUser`]) and that is `None`.
/// Don't give visitors who aren't signed in one shared id (`"guest"`): they would count as one user.
///
/// Return a borrowed id from a field (`Some(Cow::Borrowed(&self.id))`) to keep
/// the request path allocation-free. `String`, `&'static str`, and the integer
/// types implement it (the user *is* the id), and so does `serde_json::Value`
/// for claims-like users: `id`, else `sub` (a string or an integer), else a
/// string or integer value itself.
///
/// When the id is one field, [`impl_viewdat_user!`](crate::impl_viewdat_user) writes the impl:
///
/// ```
/// struct Account { id: String, name: String }
/// viewdat::impl_viewdat_user!(Account, id);
/// ```
///
/// or by hand:
///
/// ```
/// use viewdat::ViewdatUser;
/// use std::borrow::Cow;
/// struct Account { id: String, name: String }
/// impl ViewdatUser for Account {
///     fn id(&self) -> Option<Cow<'_, str>> { Some(Cow::Borrowed(&self.id)) }
/// }
/// ```
pub trait ViewdatUser: Send + Sync + 'static {
    /// A stable, unique id for this user; `None` when it has none (then the
    /// app's [`identity`](crate::App::identity) option must supply one).
    fn id(&self) -> Option<Cow<'_, str>>;
}

/// Implements [`ViewdatUser`] for a struct whose id is one field (a `String`, `&'static str`, or
/// integer, or anything else that is a `ViewdatUser`): `viewdat::impl_viewdat_user!(Account, id);`.
#[macro_export]
macro_rules! impl_viewdat_user {
    ($user:ty, $field:ident) => {
        impl $crate::ViewdatUser for $user {
            fn id(&self) -> ::core::option::Option<::std::borrow::Cow<'_, str>> {
                $crate::ViewdatUser::id(&self.$field)
            }
        }
    };
}

impl<T: ViewdatUser> ViewdatUser for std::sync::Arc<T> {
    fn id(&self) -> Option<Cow<'_, str>> {
        (**self).id()
    }
}
impl<T: ViewdatUser> ViewdatUser for Box<T> {
    fn id(&self) -> Option<Cow<'_, str>> {
        (**self).id()
    }
}
impl ViewdatUser for String {
    fn id(&self) -> Option<Cow<'_, str>> {
        Some(Cow::Borrowed(self))
    }
}
impl ViewdatUser for &'static str {
    fn id(&self) -> Option<Cow<'_, str>> {
        Some(Cow::Borrowed(self))
    }
}
macro_rules! int_user {
    ($($t:ty),*) => {$(
        impl ViewdatUser for $t {
            fn id(&self) -> Option<Cow<'_, str>> {
                Some(Cow::Owned(self.to_string()))
            }
        }
    )*};
}
int_user!(u32, u64, i32, i64, u128, i128, usize);

/// A non-empty string, or a safe integer (|n| < 2^53, as in TypeScript), as an identity.
fn key(v: &serde_json::Value) -> Option<Cow<'_, str>> {
    const SAFE: i64 = 1 << 53;
    match v {
        serde_json::Value::String(s) if !s.is_empty() => Some(Cow::Borrowed(s)),
        serde_json::Value::Number(n) => match (n.as_i64(), n.as_u64()) {
            (Some(i), _) if i.abs() < SAFE => Some(Cow::Owned(i.to_string())),
            (None, Some(u)) if u < SAFE as u64 => Some(Cow::Owned(u.to_string())),
            _ => None,
        },
        _ => None,
    }
}

/// Claims-like users (decoded JWTs, session JSON): `id`, else `sub`, else the
/// value itself when it is a string or an integer.
impl ViewdatUser for serde_json::Value {
    fn id(&self) -> Option<Cow<'_, str>> {
        match self {
            serde_json::Value::Object(m) => m
                .get("id")
                .and_then(key)
                .or_else(|| m.get("sub").and_then(key)),
            other => key(other),
        }
    }
}

/// What the auth hook may return: a user, or an `Option` of one, `None` for a visitor who isn't signed in.
pub trait IntoUser: Send {
    /// The user's type, which `ctx.user::<User>()` reads.
    type User: ViewdatUser;
    /// The user, or `None` for an anonymous request.
    fn into_user(self) -> Option<Self::User>;
}
impl<U: ViewdatUser> IntoUser for U {
    type User = U;
    fn into_user(self) -> Option<U> {
        Some(self)
    }
}
impl<U: ViewdatUser> IntoUser for Option<U> {
    type User = U;
    fn into_user(self) -> Option<U> {
        self
    }
}

/// The type-erased form the context stores: the id, and the concrete value for downcasting.
pub(crate) trait ErasedUser: Send + Sync {
    fn as_any(&self) -> &dyn Any;
    fn id(&self) -> Option<Cow<'_, str>>;
    fn type_name(&self) -> &'static str;
}
impl<T: ViewdatUser> ErasedUser for T {
    fn as_any(&self) -> &dyn Any {
        self
    }
    fn id(&self) -> Option<Cow<'_, str>> {
        ViewdatUser::id(self)
    }
    fn type_name(&self) -> &'static str {
        std::any::type_name::<T>()
    }
}

#[cfg(test)]
mod tests {
    use super::ViewdatUser;
    use serde_json::json;

    #[test]
    fn claims_use_id_then_sub_then_the_value_itself() {
        assert_eq!(
            json!({ "id": "u1", "sub": "s" }).id().as_deref(),
            Some("u1")
        );
        assert_eq!(json!({ "id": 7, "sub": "s" }).id().as_deref(), Some("7"));
        assert_eq!(json!({ "sub": "s", "iat": 1 }).id().as_deref(), Some("s"));
        assert_eq!(json!({ "id": 1.5, "sub": "s" }).id().as_deref(), Some("s"));
        assert_eq!(json!("u2").id().as_deref(), Some("u2"));
        assert_eq!(json!(42).id().as_deref(), Some("42"));
        assert_eq!(json!({ "name": "x" }).id(), None);
        assert_eq!(json!(null).id(), None);
        assert_eq!(7u64.id().as_deref(), Some("7"));
    }

    #[test]
    fn claims_skip_empty_unsafe_and_non_scalar_ids() {
        assert_eq!(json!({ "id": "", "sub": "s" }).id().as_deref(), Some("s"));
        assert_eq!(json!({ "id": "" }).id(), None);
        assert_eq!(json!("").id(), None);
        assert_eq!(json!({ "id": true, "sub": "s" }).id().as_deref(), Some("s"));
        assert_eq!(json!({ "id": [1], "sub": "s" }).id().as_deref(), Some("s"));
        assert_eq!(
            json!({ "id": {"a": 1}, "sub": "s" }).id().as_deref(),
            Some("s")
        );
        let max = (1i64 << 53) - 1;
        assert_eq!(
            json!({ "id": max }).id().as_deref(),
            Some(max.to_string().as_str())
        );
        assert_eq!(
            json!({ "id": -max }).id().as_deref(),
            Some((-max).to_string().as_str())
        );
        assert_eq!(
            json!({ "id": 1i64 << 53, "sub": "s" }).id().as_deref(),
            Some("s")
        );
        assert_eq!(
            json!({ "id": u64::MAX, "sub": "s" }).id().as_deref(),
            Some("s")
        );
        assert_eq!(json!({ "id": -(1i64 << 53) }).id(), None);
    }
}
