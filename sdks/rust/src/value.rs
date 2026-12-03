//! Values: state references, literals, typed prop values, and token enums
//! (protocol §4).

use serde::{Serialize, Serializer};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::marker::PhantomData;

/// A JSON object (`serde_json::Map`).
pub type Object = Map<String, Value>;

/// `{ "$state": key, "eq"?, "not"? }` (protocol §4.1). Build it with [`state`].
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct StateRef {
    key: String,
    eq: Option<Value>,
    not: bool,
}

/// A state reference: `state("plan")`, `state("plan").eq("pro")`, `state("hidden").not()`.
pub fn state(key: impl Into<String>) -> StateRef {
    StateRef {
        key: key.into(),
        eq: None,
        not: false,
    }
}

impl StateRef {
    /// Turns the reference into a boolean: deep equality with the state value.
    #[allow(clippy::should_implement_trait)]
    pub fn eq(mut self, value: impl Into<Value>) -> Self {
        self.eq = Some(value.into());
        self
    }

    /// Negates (the value's truthiness, or the `eq` comparison). Also available as `!state("k")`.
    #[allow(clippy::should_implement_trait)]
    pub fn not(mut self) -> Self {
        self.not = true;
        self
    }

    /// The state key.
    pub fn key(&self) -> &str {
        &self.key
    }

    /// The wire form `{ "$state": key, ... }`.
    pub fn to_value(&self) -> Value {
        self.clone().into_value()
    }

    fn into_value(self) -> Value {
        let mut m = Map::new();
        m.insert("$state".into(), Value::String(self.key));
        if let Some(eq) = self.eq {
            m.insert("eq".into(), eq);
        }
        if self.not {
            m.insert("not".into(), Value::Bool(true));
        }
        Value::Object(m)
    }
}

impl std::ops::Not for StateRef {
    type Output = StateRef;
    fn not(self) -> StateRef {
        StateRef::not(self)
    }
}

impl From<StateRef> for Value {
    fn from(r: StateRef) -> Value {
        r.into_value()
    }
}

impl Serialize for StateRef {
    /// The same object as [`to_value`](Self::to_value), without building it first.
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let len = 1 + self.eq.is_some() as usize + self.not as usize;
        let mut m = s.serialize_map(Some(len))?;
        m.serialize_entry("$state", &self.key)?;
        if let Some(eq) = &self.eq {
            m.serialize_entry("eq", eq)?;
        }
        if self.not {
            m.serialize_entry("not", &true)?;
        }
        m.end()
    }
}

/// `{ "$env": key, "eq"?, "min"?, "not"? }` (protocol §4.4): a fact about the device the client runs on.
/// Build it with [`env()`](fn@env).
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct EnvRef {
    key: String,
    eq: Option<Value>,
    min: Option<String>,
    not: bool,
}

/// An environment reference: `env("breakpoint")`, `env("breakpoint").eq("md")`,
/// `env("breakpoint").min("md")`, `env("reducedMotion").not()`. The key is one of `breakpoint`,
/// `orientation`, `colorScheme`, and `reducedMotion`; development mode fails a response that holds
/// any other key, an `eq` or `min` outside the key's domain, or a breakpoint name newer than the
/// client's catalog (protocol §4.4).
pub fn env(key: impl Into<String>) -> EnvRef {
    EnvRef {
        key: key.into(),
        eq: None,
        min: None,
        not: false,
    }
}

impl EnvRef {
    /// Turns the reference into a boolean: deep equality with the fact.
    ///
    /// # Panics
    /// If `min` is already set: the two don't combine (protocol §4.4).
    #[allow(clippy::should_implement_trait)]
    pub fn eq(mut self, value: impl Into<Value>) -> Self {
        assert!(
            self.min.is_none(),
            "viewdat: an $env reference takes eq or min, not both"
        );
        self.eq = Some(value.into());
        self
    }

    /// Breakpoints only: `true` on `breakpoint` and every wider breakpoint, in the catalog's
    /// `breakpoints` order. `env("breakpoint").min("lg").not()` means "narrower than `lg`".
    ///
    /// # Panics
    /// On a key other than `breakpoint`, or if `eq` is already set (protocol §4.4).
    pub fn min(mut self, breakpoint: impl Into<String>) -> Self {
        assert!(
            self.key == "breakpoint",
            "viewdat: min is only allowed on $env \"breakpoint\", not \"{}\"",
            self.key
        );
        assert!(
            self.eq.is_none(),
            "viewdat: an $env reference takes eq or min, not both"
        );
        self.min = Some(breakpoint.into());
        self
    }

    /// Negates (the fact's truthiness, or the `eq` comparison). Also available as `!env("k")`.
    #[allow(clippy::should_implement_trait)]
    pub fn not(mut self) -> Self {
        self.not = true;
        self
    }

    /// The key.
    pub fn key(&self) -> &str {
        &self.key
    }

    /// The wire form `{ "$env": key, ... }`.
    pub fn to_value(&self) -> Value {
        self.clone().into_value()
    }

    fn into_value(self) -> Value {
        let mut m = Map::new();
        m.insert("$env".into(), Value::String(self.key));
        if let Some(eq) = self.eq {
            m.insert("eq".into(), eq);
        }
        if let Some(min) = self.min {
            m.insert("min".into(), Value::String(min));
        }
        if self.not {
            m.insert("not".into(), Value::Bool(true));
        }
        Value::Object(m)
    }
}

impl std::ops::Not for EnvRef {
    type Output = EnvRef;
    fn not(self) -> EnvRef {
        EnvRef::not(self)
    }
}

impl From<EnvRef> for Value {
    fn from(r: EnvRef) -> Value {
        r.into_value()
    }
}

impl Serialize for EnvRef {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let len = 1 + self.eq.is_some() as usize + self.min.is_some() as usize + self.not as usize;
        let mut m = s.serialize_map(Some(len))?;
        m.serialize_entry("$env", &self.key)?;
        if let Some(eq) = &self.eq {
            m.serialize_entry("eq", eq)?;
        }
        if let Some(min) = &self.min {
            m.serialize_entry("min", min)?;
        }
        if self.not {
            m.serialize_entry("not", &true)?;
        }
        m.end()
    }
}

/// `{ "$literal": value }` (protocol §4.2): delivered verbatim, never resolved.
#[derive(Debug, Clone, PartialEq)]
#[must_use]
pub struct Literal(pub Value);

/// Wraps data that contains `$`-prefixed keys so the client doesn't treat it as a reference.
pub fn literal(value: impl Into<Value>) -> Literal {
    Literal(value.into())
}

impl From<Literal> for Value {
    fn from(l: Literal) -> Value {
        let mut m = Map::new();
        m.insert("$literal".into(), l.0);
        Value::Object(m)
    }
}

impl Serialize for Literal {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        Value::from(self.clone()).serialize(s)
    }
}

/// A design-token enum generated from a catalog's `tokens` (`Space::Md`, `Tone::Danger`).
pub trait Token: Copy {
    /// The token group (`"space"`).
    const GROUP: &'static str;
    /// The wire value (`"md"`).
    fn as_str(self) -> &'static str;
}

/// A typed prop value: the plain value of type `T`, or a [`StateRef`] or
/// [`Literal`] in its place. Generated builders take `impl Into<Prop<T>>`, so
/// `Text::new("Hi")` and `Text::new(state("greeting"))` both work.
#[derive(Debug, Clone, PartialEq)]
pub struct Prop<T> {
    value: Value,
    _t: PhantomData<fn() -> T>,
}

impl<T> Prop<T> {
    /// A prop from any JSON value (no type check).
    pub fn raw(value: Value) -> Self {
        Prop {
            value,
            _t: PhantomData,
        }
    }
    /// The JSON value.
    pub fn into_value(self) -> Value {
        self.value
    }
}

impl<T> From<Prop<T>> for Value {
    fn from(p: Prop<T>) -> Value {
        p.value
    }
}

impl<T> From<StateRef> for Prop<T> {
    fn from(r: StateRef) -> Self {
        Prop::raw(r.into_value())
    }
}

impl<T> From<EnvRef> for Prop<T> {
    fn from(r: EnvRef) -> Self {
        Prop::raw(r.into_value())
    }
}

impl<T> From<Literal> for Prop<T> {
    fn from(l: Literal) -> Self {
        Prop::raw(l.into())
    }
}

impl<T: Token> From<T> for Prop<T> {
    fn from(t: T) -> Self {
        Prop::raw(Value::String(t.as_str().to_owned()))
    }
}

impl From<&str> for Prop<String> {
    fn from(s: &str) -> Self {
        Prop::raw(Value::String(s.to_owned()))
    }
}
impl From<String> for Prop<String> {
    fn from(s: String) -> Self {
        Prop::raw(Value::String(s))
    }
}
impl From<&String> for Prop<String> {
    fn from(s: &String) -> Self {
        Prop::raw(Value::String(s.clone()))
    }
}
impl From<Cow<'_, str>> for Prop<String> {
    fn from(s: Cow<'_, str>) -> Self {
        Prop::raw(Value::String(s.into_owned()))
    }
}
impl From<bool> for Prop<bool> {
    fn from(b: bool) -> Self {
        Prop::raw(Value::Bool(b))
    }
}

/// A breakpoint map (catalog-format §2): a value per window width, for the props that take one.
/// A level applies from its breakpoint up until a wider one sets another value.
///
/// `Stack::new().gap(Responsive::base(Space::Sm).at(Breakpoint::Lg, Space::Md))`
#[derive(Debug, Clone, PartialEq)]
pub struct Responsive<T, B> {
    base: T,
    levels: Vec<(B, T)>,
}

impl<T, B: Token> Responsive<T, B> {
    /// The value below every breakpoint given with [`at`](Self::at).
    pub fn base(value: T) -> Self {
        Responsive {
            base: value,
            levels: Vec::new(),
        }
    }
    /// The value from `breakpoint` up.
    #[must_use]
    pub fn at(mut self, breakpoint: B, value: T) -> Self {
        self.levels.push((breakpoint, value));
        self
    }
}

impl<V: Into<Prop<T>>, T, B: Token> From<Responsive<V, B>> for Prop<Responsive<T, B>> {
    fn from(r: Responsive<V, B>) -> Self {
        let mut map = serde_json::Map::new();
        map.insert("base".to_owned(), r.base.into().into_value());
        for (b, v) in r.levels {
            map.insert(b.as_str().to_owned(), v.into().into_value());
        }
        Prop::raw(Value::Object(map))
    }
}
impl<T: Token, B> From<T> for Prop<Responsive<T, B>> {
    fn from(t: T) -> Self {
        Prop::raw(Prop::<T>::from(t).into_value())
    }
}
macro_rules! plain_responsive {
    ($($of:ty: $($from:ty),*;)*) => {$($(
        impl<B> From<$from> for Prop<Responsive<$of, B>> {
            fn from(v: $from) -> Self {
                Prop::raw(Prop::<$of>::from(v).into_value())
            }
        }
    )*)*};
}
plain_responsive! {
    String: &str, String;
    bool: bool;
    i64: i8, i16, i32, i64, isize, u8, u16, u32, u64, usize;
    f64: i8, i16, i32, i64, isize, u8, u16, u32, u64, usize, f32, f64;
    Value: Value, &str, String, bool;
}

macro_rules! int_props {
    ($($t:ty),*) => {$(
        impl From<$t> for Prop<i64> {
            fn from(n: $t) -> Self {
                Prop::raw(Value::from(n))
            }
        }
        impl From<$t> for Prop<f64> {
            fn from(n: $t) -> Self {
                Prop::raw(Value::from(n))
            }
        }
    )*};
}
int_props!(i8, i16, i32, i64, isize, u8, u16, u32, u64, usize);

impl From<f64> for Prop<f64> {
    fn from(n: f64) -> Self {
        Prop::raw(number(n))
    }
}
impl From<f32> for Prop<f64> {
    fn from(n: f32) -> Self {
        Prop::raw(number(n as f64))
    }
}

/// JSON number for an f64; integral values are stored as integers (`1600`, not `1600.0`).
pub(crate) fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9.007_199_254_740_992e15 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

impl<T: Token> From<T> for Prop<Value> {
    fn from(t: T) -> Self {
        Prop::raw(Value::String(t.as_str().to_owned()))
    }
}
impl From<Value> for Prop<Value> {
    fn from(v: Value) -> Self {
        Prop::raw(v)
    }
}
impl From<&str> for Prop<Value> {
    fn from(s: &str) -> Self {
        Prop::raw(Value::String(s.to_owned()))
    }
}
impl From<String> for Prop<Value> {
    fn from(s: String) -> Self {
        Prop::raw(Value::String(s))
    }
}
impl From<bool> for Prop<Value> {
    fn from(b: bool) -> Self {
        Prop::raw(Value::Bool(b))
    }
}

/// Anything that can become a JSON object: `json!({...})`, a `serde_json::Map`,
/// or `(key, value)` pairs (`[("promo", "".into())]`). Used for state, meta,
/// args, and params.
pub trait IntoObject {
    /// The object.
    fn into_object(self) -> Object;
}

impl IntoObject for Object {
    fn into_object(self) -> Object {
        self
    }
}

impl IntoObject for Value {
    /// # Panics
    /// If the value isn't a JSON object.
    fn into_object(self) -> Object {
        match self {
            Value::Object(m) => m,
            Value::Null => Map::new(),
            other => panic!("viewdat: expected a JSON object, got {other}"),
        }
    }
}

impl<K: Into<String>, V: Into<Value>, const N: usize> IntoObject for [(K, V); N] {
    fn into_object(self) -> Object {
        self.into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect()
    }
}

impl<K: Into<String>, V: Into<Value>> IntoObject for Vec<(K, V)> {
    fn into_object(self) -> Object {
        self.into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect()
    }
}

impl<K: Into<String>, V: Into<Value>> IntoObject for std::collections::BTreeMap<K, V> {
    fn into_object(self) -> Object {
        self.into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect()
    }
}

impl<K: Into<String>, V: Into<Value>, S> IntoObject for std::collections::HashMap<K, V, S> {
    fn into_object(self) -> Object {
        self.into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect()
    }
}
