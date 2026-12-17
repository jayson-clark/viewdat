// End-to-end check of examples/web against examples/server, via headless Chrome + CDP.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// CHROME_PATH overrides the browser binary (CI sets it); the default is macOS Chrome.
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const APP = process.argv[2] ?? "http://localhost:5173";
const OUT = process.argv[3];
const port = Number(process.env.CDP_PORT ?? 9333);
const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${mkdtempSync(join(tmpdir(), "cdp-"))}`,
    "--no-first-run",
    ...(process.env.CI ? ["--no-sandbox", "--disable-gpu"] : []),
    "--window-size=900,1200",
    "about:blank",
  ],
  { stdio: "ignore" },
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let targets;
for (let i = 0; i < 50; i++) {
  try {
    targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    if (targets.length) break;
  } catch {}
  await sleep(100);
}
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const pending = new Map();
const consoleErrors = [];
const requests = [];
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
  if (m.method === "Runtime.consoleAPICalled" && (m.params.type === "error" || m.params.type === "warning"))
    consoleErrors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
  if (m.method === "Runtime.exceptionThrown") consoleErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (m.method === "Network.requestWillBeSent" && m.params.request.url.includes(`:${process.env.SERVER_PORT ?? 8787}`))
    requests.push(`${m.params.request.method} ${new URL(m.params.request.url).pathname} ${m.params.request.postData ?? ""}`);
});
const send = (method, params = {}) =>
  new Promise((r) => {
    const i = ++id;
    pending.set(i, r);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
const evaluate = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
await send("Runtime.enable");
await send("Network.enable");
await send("Page.enable");

const SERVER = `http://localhost:${process.env.SERVER_PORT ?? 8787}`;
const resetCart = () =>
  fetch(`${SERVER}/cart`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Viewdat-Protocol": "1.0" },
    body: JSON.stringify({ event: "cart.reset" }),
  });

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const waitFor = async (expr, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await evaluate(`try { return !!(${expr}) } catch { return false }`)) return true;
    await sleep(50);
  }
  return false;
};
const clickText = (sel, t) =>
  evaluate(
    `const el=[...document.querySelectorAll(${JSON.stringify(sel)})].find(e=>e.innerText.includes(${JSON.stringify(t)})); if(!el) throw new Error("no " + ${JSON.stringify(sel + " " + t)}); el.click(); return true`,
  );
const typeInto = (label, value) =>
  evaluate(`
  const f=[...document.querySelectorAll('label')].find(l=>l.innerText.includes(${JSON.stringify(label)})); const i=document.getElementById(f.htmlFor);
  const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(i, ${JSON.stringify(value)});
  i.dispatchEvent(new Event('input',{bubbles:true})); return true`);
const screenshot = async (name) => {
  if (!OUT) return;
  const r = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(r.result.data, "base64"));
};

try {
  // A server reused from an earlier run may remember a promo or a smaller cart: start from the demo state.
  await resetCart();
  await send("Page.navigate", { url: APP + "/" });
  check("home renders from the server", await waitFor(`document.body.innerText.includes("Viewdat example")`));
  check(
    "progressive: the deferred part shows its skeleton first",
    await waitFor(`document.querySelector(".skeleton") && !document.body.innerText.includes("Recommended for you")`, 1500),
  );
  check(
    "progressive: recommendations stream in and replace the skeleton",
    await waitFor(`document.body.innerText.includes("Recommended for you") && !document.querySelector(".skeleton")`),
  );
  check("the h1 is a real heading (std Text heading)", await waitFor(`document.querySelector("h1")?.innerText === "Viewdat example"`));
  check(
    "head metadata: document.title and the description tag follow the view",
    await waitFor(`document.title === "Viewdat shop" && document.querySelector('meta[name="description"]')?.content.includes("server-driven shop")`),
  );
  check("region: the promo view renders inside the home route", await waitFor(`document.querySelector(".home-header")?.innerText.includes("Use code SAVE10")`));
  check("extending std: two ProductCards from the server", await waitFor(`document.querySelectorAll(".product-card").length === 2`));
  check(
    "server theme: shop@1 was fetched and restyles std's primary button",
    (await waitFor(
      `getComputedStyle([...document.querySelectorAll("a")].find((b) => b.innerText.includes("See your cart"))).color.match(/rgb\\((124, 58, 237|167, 139, 250)\\)/)`,
    )) && requests.some((r) => decodeURIComponent(r).startsWith("GET /_viewdat/themes/shop@1")),
    requests.filter((r) => r.includes("themes")).join(" | "),
  );
  check(
    "$env: the aside shows at 900px wide",
    await waitFor(`[...document.querySelectorAll("p")].find((p) => p.innerText === "Why server-driven?")?.getClientRects().length > 0`),
  );
  await send("Emulation.setDeviceMetricsOverride", { width: 500, height: 900, deviceScaleFactor: 1, mobile: false });
  check(
    "$env: the aside is hidden below md (500px)",
    await waitFor(`[...document.querySelectorAll("p")].find((p) => p.innerText === "Why server-driven?")?.getClientRects().length === 0`),
  );
  await send("Emulation.clearDeviceMetricsOverride");
  await screenshot("1-home");

  await clickText(".list-item", "Cart");
  check("navigate to /cart via React Router", await waitFor(`location.pathname === "/cart" && document.querySelector(".badge")`));
  // Start from a known state: a server reused from an earlier run has a smaller cart, so use the screen's own reset button.
  await waitFor(`[...document.querySelectorAll("button")].some((b) => b.innerText.includes("Reset demo cart"))`);
  await clickText("button", "Reset demo cart");
  {
    const ok = await waitFor(`document.querySelectorAll(".list-item").length === 3 && document.querySelector(".badge").innerText === "3"`);
    // On failure, say what was there.
    const seen = ok
      ? ""
      : await evaluate(
          `return location.pathname + " items=" + document.querySelectorAll(".list-item").length + " badge=" + (document.querySelector(".badge")?.innerText ?? "none")`,
        );
    check("cart shows 3 items and badge 3", ok, seen);
  }
  await screenshot("2-cart");

  await evaluate(`document.querySelector('[aria-label="Remove Server-driven mug"]').click(); return true`);
  check(
    "remove: row gone, badge 2, total updated, toast",
    await waitFor(
      `document.querySelectorAll(".list-item").length === 2 && document.querySelector(".badge").innerText === "2" && document.body.innerText.includes("Total $33.00") && document.querySelector(".toast")?.innerText === "Removed"`,
    ),
  );

  await typeInto("Promo code", "bogus");
  await clickText("button", "Apply promo");
  check("invalid promo: server error shown via setState", await waitFor(`document.body.innerText.includes('"BOGUS" isn\\'t a valid code')`));
  await typeInto("Promo code", "save10");
  await clickText("button", "Apply promo");
  check(
    "valid promo: total replaced, field cleared, toast",
    await waitFor(
      `document.body.innerText.includes("Promo SAVE10") && document.querySelector('input:not([type="checkbox"])').value === "" && document.body.innerText.includes("Promo applied")`,
    ),
  );
  await screenshot("3-cart-promo");

  // Another device of the same user removes an item; this tab only hears about it through the cart channel.
  await evaluate(
    `await fetch("http://localhost:${process.env.SERVER_PORT ?? 8787}/cart", { method: "POST", headers: { "Content-Type": "application/json", "Viewdat-Protocol": "1.0" }, body: JSON.stringify({ event: "cart.remove", args: { sku: "tee" } }) }); return true`,
  );
  check(
    "live channel: a change made elsewhere updates this tab",
    await waitFor(
      `document.querySelectorAll(".list-item").length === 1 && document.querySelector(".badge").innerText === "1" && document.body.innerText.includes("Viewdat T-shirt") === false`,
    ),
  );
  check(
    "channels arrive over SSE",
    requests.some((r) => r.startsWith("GET /_viewdat/stream")),
    requests.filter((r) => r.includes("_viewdat")).join(" | "),
  );

  await clickText("a", "Size guide");
  check(
    "sheet presentation opens a dialog over the cart",
    await waitFor(`document.querySelector('[role="dialog"], dialog[open]')?.innerText.includes("Size guide") && location.pathname === "/cart"`),
  );
  await screenshot("4-sheet");
  await evaluate(`[...document.querySelectorAll('[role="dialog"] button, dialog button')].find(b=>b.innerText.includes("Done")).click(); return true`);
  check("back dismisses the sheet", await waitFor(`!document.querySelector('[role="dialog"], dialog[open]') && location.pathname === "/cart"`));

  await clickText("a", "Size guide");
  await waitFor(`document.querySelector('[role="dialog"]')?.innerText.includes("Size guide")`);
  check(
    "presenting pushes a marked history entry at the same URL",
    await waitFor(`history.state?.__viewdatPresented !== undefined && location.pathname === "/cart"`),
  );
  await evaluate(`history.back(); return true`);
  check("browser back dismisses the sheet and stays on /cart", await waitFor(`!document.querySelector('[role="dialog"]') && location.pathname === "/cart"`));

  // The region is empty (204) while a promo is applied.
  await send("Page.navigate", { url: APP + "/" });
  await waitFor(`document.body.innerText.includes("Viewdat example")`);
  await sleep(500);
  check("empty region: no promo once the cart has one (204)", !(await evaluate(`return document.body.innerText.includes("Use code SAVE10")`)));
  await resetCart();
  await send("Page.navigate", { url: APP + "/" });
  check("region comes back after the cart is reset", await waitFor(`document.body.innerText.includes("Use code SAVE10")`));
  await clickText(".product-card", "Viewdat T-shirt");
  check(
    "ProductCard navigates to the product view; head metadata has Open Graph",
    await waitFor(
      `location.pathname === "/product/tee" && document.title === "Viewdat T-shirt" && document.querySelector('meta[property="og:type"]')?.content === "product" && document.querySelector("h1")?.innerText === "Viewdat T-shirt"`,
    ),
  );
  await screenshot("3b-product");

  await send("Page.navigate", { url: APP + "/signup" });
  await waitFor(`document.body.innerText.includes("Create an account")`);
  await clickText("button", "Create account");
  check(
    "signup validation errors from the server",
    await waitFor(`document.body.innerText.includes("Enter a valid email") && document.body.innerText.includes("Use at least 8 characters")`),
  );
  await typeInto("Email", "taken@example.com");
  await typeInto("Password", "longenough");
  await clickText("button", "Create account");
  check("taken email rejected", await waitFor(`document.body.innerText.includes("already registered")`));
  const email = `new-${Date.now()}@example.com`; // registered by the run: a reused server needs a fresh one
  await typeInto("Email", email);
  await clickText("button", "Create account");
  check(
    "success navigates (replace) to /welcome",
    await waitFor(`location.pathname === "/welcome" && document.body.innerText.includes(${JSON.stringify(email)})`),
  );
  await screenshot("5-welcome");

  await send("Page.navigate", { url: APP + "/feed" });
  check("feed renders page 0 (20 posts)", await waitFor(`document.querySelectorAll('.list-item').length === 20`));
  await evaluate(`window.scrollTo(0, document.body.scrollHeight); return true`);
  check("endReached inserts page 1", await waitFor(`document.querySelectorAll('.list-item').length === 40`, 6000));
  // A server reused from an earlier run remembers the like: undo it first.
  const likeBtn = `document.querySelector('[aria-label="Like post 0"]')`;
  if (await evaluate(`return ${likeBtn}.checked`)) {
    await evaluate(`${likeBtn}.click(); return true`);
    await waitFor(`!${likeBtn}.checked && ${likeBtn}.closest("label").innerText.trim() === "♥ 0"`);
  }
  const firstLike = await evaluate(`const b=document.querySelector('[aria-label="Like post 0"]'); const before=b.checked; b.click(); return before`);
  check(
    "like is immediate (the checkbox is bound to state)",
    firstLike === false && (await waitFor(`document.querySelector('[aria-label="Like post 0"]').checked`, 500)),
  );
  check(
    "like confirmed by server (label update op)",
    await waitFor(`document.querySelector('[aria-label="Like post 0"]').closest("label").innerText.includes("♥ 1")`),
  );
  for (let i = 0; i < 6; i++) {
    await evaluate(`window.scrollTo(0, document.body.scrollHeight); return true`);
    await sleep(400);
  }
  const counts = await evaluate(
    `return { rows: document.querySelectorAll('.list-item').length, placeholders: document.querySelectorAll('.page-placeholder').length }`,
  );
  check("windowing keeps ≤ 5 real pages", counts.rows <= 100 && counts.placeholders >= 1, JSON.stringify(counts));
  await screenshot("6-feed");

  await send("Page.navigate", { url: APP + "/std" });
  check("std Region: /std/presses loads in its own request", await waitFor(`document.body.innerText.includes("Pressed ")`));
  const pressed = await evaluate(`return Number(document.body.innerText.match(/Pressed (\\d+) times/)[1])`);
  await clickText("button", "Press");
  check(
    "std Region: its event goes to its own path and updates it",
    (await waitFor(`document.body.innerText.includes("Pressed ${pressed + 1} times")`)) && requests.some((r) => r.startsWith("POST /std/presses ")),
    requests.filter((r) => r.includes("presses")).join(" | "),
  );

  // /std shows an Embed the registry doesn't allow, on purpose.
  const unexpected = consoleErrors.filter((e) => !e.includes('url_blocked: Embed of "https://example.com/"'));
  check("no console errors or warnings", unexpected.length === 0, unexpected.slice(0, 5).join(" | "));
} catch (e) {
  check("script error", false, e.message);
  if (consoleErrors.length) console.log(`console errors:\n${consoleErrors.slice(0, 10).join("\n")}`);
} finally {
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed; ${requests.length} requests to the server`);
  console.log(requests.slice(0, 12).join("\n"));
  ws.close();
  chrome.kill();
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
