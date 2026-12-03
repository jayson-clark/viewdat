/** In-memory "database" for the example. Each user gets their own cart and likes. */

export interface Product {
  sku: string;
  name: string;
  price: number;
  blurb: string;
  /** The product picture's color (the example draws a flat swatch instead of shipping photos). */
  color: string;
}

export const products: Product[] = [
  { sku: "tee", name: "Viewdat T-shirt", price: 2400, blurb: "Soft cotton, cut from the same pattern on every platform.", color: "2563eb" },
  { sku: "mug", name: "Server-driven mug", price: 1400, blurb: "Holds 350 ml. The handle is rendered natively.", color: "15803d" },
  { sku: "cap", name: "Op batch cap", price: 1900, blurb: "Six panels, applied atomically.", color: "b45309" },
  { sku: "socks", name: "Atomic socks", price: 900, blurb: "Two per pair. Never half-applied.", color: "dc2626" },
];

/** A media value (the std `Image` and `ProductCard.image` shape): an inline SVG swatch, so the example needs no image host. */
export const productImage = (p: Product) => ({
  src: `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='200'%3E%3Crect width='320' height='200' fill='%23${p.color}'/%3E%3C/svg%3E`,
  width: 320,
  height: 200,
  alt: p.name,
  placeholder: { color: `#${p.color}` },
});

export const PROMOS: Record<string, number> = { SAVE10: 0.1, HALF: 0.5 };

interface UserData {
  cart: string[];
  promo: string | null;
  likes: Set<number>;
  accounts: Set<string>;
}

const users = new Map<string, UserData>();

export function userData(id: string): UserData {
  let u = users.get(id);
  if (!u) users.set(id, (u = { cart: ["tee", "mug", "socks"], promo: null, likes: new Set(), accounts: new Set(["taken@example.com"]) }));
  return u;
}

export function cartOf(id: string) {
  const u = userData(id);
  const items = u.cart.map((sku) => products.find((p) => p.sku === sku)!);
  const subtotal = items.reduce((s, p) => s + p.price, 0);
  const discount = u.promo ? Math.round(subtotal * PROMOS[u.promo]!) : 0;
  return { items, subtotal, discount, total: subtotal - discount, promo: u.promo };
}

export const PAGE_SIZE = 20;
export const FEED_PAGES = 50;

export interface Post {
  id: number;
  author: string;
  text: string;
  likes: number;
}

/** Deterministic posts, so any page can be re-rendered without remembering anything. */
export function post(id: number): Post {
  const authors = ["ada", "grace", "linus", "barbara", "ken"];
  return { id, author: authors[id % authors.length]!, text: `Post #${id}: server-driven UI is just data.`, likes: (id * 7) % 23 };
}

export function page(n: number): Post[] {
  return Array.from({ length: PAGE_SIZE }, (_, i) => post(n * PAGE_SIZE + i));
}
