//! In-memory "database" for the example. Each user gets their own cart and likes.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};

pub struct Product {
    pub sku: &'static str,
    pub name: &'static str,
    pub price: u32,
    pub blurb: &'static str,
    /// The product picture's color (the example draws a flat swatch instead of shipping photos).
    pub color: &'static str,
}

pub const PRODUCTS: [Product; 4] = [
    Product {
        sku: "tee",
        name: "Viewdat T-shirt",
        price: 2400,
        blurb: "Soft cotton, cut from the same pattern on every platform.",
        color: "2563eb",
    },
    Product {
        sku: "mug",
        name: "Server-driven mug",
        price: 1400,
        blurb: "Holds 350 ml. The handle is rendered natively.",
        color: "15803d",
    },
    Product {
        sku: "cap",
        name: "Op batch cap",
        price: 1900,
        blurb: "Six panels, applied atomically.",
        color: "b45309",
    },
    Product {
        sku: "socks",
        name: "Atomic socks",
        price: 900,
        blurb: "Two per pair. Never half-applied.",
        color: "dc2626",
    },
];

/// A media value (the std `Image` and `ProductCard.image` shape): an inline SVG swatch, so the example needs no image host.
pub fn product_image(p: &Product) -> viewdat::Value {
    viewdat::json!({
        "src": format!(
            "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='200'%3E%3Crect width='320' height='200' fill='%23{}'/%3E%3C/svg%3E",
            p.color
        ),
        "width": 320,
        "height": 200,
        "alt": p.name,
        "placeholder": { "color": format!("#{}", p.color) },
    })
}

/// Promo code → discount rate.
pub fn promo_rate(code: &str) -> Option<f64> {
    match code {
        "SAVE10" => Some(0.1),
        "HALF" => Some(0.5),
        _ => None,
    }
}

pub struct UserData {
    pub cart: Vec<String>,
    pub promo: Option<String>,
    pub likes: HashSet<i64>,
    pub accounts: HashSet<String>,
}

impl UserData {
    fn new() -> Self {
        UserData {
            cart: vec!["tee".into(), "mug".into(), "socks".into()],
            promo: None,
            likes: HashSet::new(),
            accounts: HashSet::from(["taken@example.com".to_owned()]),
        }
    }
}

static USERS: LazyLock<Mutex<HashMap<String, UserData>>> = LazyLock::new(Mutex::default);

/// Runs `f` with the user's data, creating it on first use.
pub fn with_user<R>(id: &str, f: impl FnOnce(&mut UserData) -> R) -> R {
    let mut users = USERS.lock().unwrap();
    f(users.entry(id.to_owned()).or_insert_with(UserData::new))
}

pub struct Cart {
    pub items: Vec<&'static Product>,
    pub subtotal: u32,
    pub discount: u32,
    pub total: u32,
    pub promo: Option<String>,
}

pub fn cart_of(id: &str) -> Cart {
    with_user(id, |u| {
        let items: Vec<&'static Product> = u
            .cart
            .iter()
            .filter_map(|sku| PRODUCTS.iter().find(|p| p.sku == sku))
            .collect();
        let subtotal = items.iter().map(|p| p.price).sum::<u32>();
        let discount = u
            .promo
            .as_deref()
            .and_then(promo_rate)
            .map(|r| (subtotal as f64 * r).round() as u32)
            .unwrap_or(0);
        Cart {
            items,
            subtotal,
            discount,
            total: subtotal - discount,
            promo: u.promo.clone(),
        }
    })
}

pub const PAGE_SIZE: i64 = 20;
pub const FEED_PAGES: i64 = 50;

pub struct Post {
    pub id: i64,
    pub author: &'static str,
    pub text: String,
    pub likes: i64,
}

/// Deterministic posts, so any page can be re-rendered without remembering anything.
pub fn post(id: i64) -> Post {
    const AUTHORS: [&str; 5] = ["ada", "grace", "linus", "barbara", "ken"];
    Post {
        id,
        author: AUTHORS[(id % 5) as usize],
        text: format!("Post #{id}: server-driven UI is just data."),
        likes: (id * 7) % 23,
    }
}

pub fn page(n: i64) -> Vec<Post> {
    (0..PAGE_SIZE).map(|i| post(n * PAGE_SIZE + i)).collect()
}
