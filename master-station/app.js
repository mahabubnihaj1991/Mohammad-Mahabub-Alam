// পণ্যের তথ্য এখানে নয়, products/products.json ফাইলে বদলান। সব দাম USD-তে।
const MODES = {
  ALL: { note: "তিন মোডের সব পণ্য।" },
  A: { label: "A · Amazon Affiliate", note: "ক্রেতা আপনার SiteStripe লিংকে গিয়ে Amazon থেকে কেনেন। এখানে শুধু ক্লিক ও আনুমানিক কমিশন; টাকা দেয় Amazon।" },
  B: { label: "B · Brand Partner", note: "ব্র্যান্ডের রেফারেল লিংক বা কোড। বিক্রি ও কমিশন দেয় ব্র্যান্ড।" },
  C: { label: "C · সরাসরি অর্ডার", note: "আপনি অর্ডার নিয়ে সাপ্লায়ারকে তার খরচ দেন। মার্জিন আপনার লক্ষ্য, কোনো অটো ট্রান্সফার নয়।" }
};
const REGIONS = {
  US: { currency: "USD", taxLabel: "সেলস ট্যাক্স % (দামের উপরে যোগ)", tax: 0, duty: 1.5, returns: 3, ads: 0 },
  // EU শুল্ক: ≤€150 চালানে প্রতি আইটেমে €3 (১ জুলাই ২০২৬ থেকে)। US শুল্ক পণ্যভেদে আলাদা, এটি উদাহরণ।
  EU: { currency: "EUR", taxLabel: "VAT % (দামের ভেতরে ধরা)", tax: 21, duty: 3, returns: 5, ads: 0 }
};
const STATUS = { pending: "অপেক্ষমাণ", approved: "অনুমোদিত", rejected: "বাতিল" };

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (n, currency = "USD") => {
  if (n == null) return "—";
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(n); }
  catch { return `${n.toFixed(2)} ${currency}`; }
};
const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage off */ } }
};

let products = [];
let orders = [];
let clicks = {};
let mode = "ALL";
const cart = new Map(Object.entries(store.get("station.cart", {})));

const region = () => $("regionSelect").value;
const currency = () => REGIONS[region()].currency;
const fxRate = () => { const n = Number($("fxInput").value); return n > 0 ? n : 1; };
const local = (usd) => (currency() === "EUR" ? usd / fxRate() : usd);
const show = (usd) => money(local(usd), currency());
const byId = (id) => products.find((p) => p.id === id);
const newId = () => `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// ---- সার্ভার ----
function status(message, warn = false) {
  $("serverStatus").className = warn ? "status warn" : "status";
  $("serverStatus").textContent = message;
}
async function api(path, body) {
  const res = await fetch(path, body && {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true
  });
  if (res.status === 404 && !body) throw new Error("পুরোনো server.py চলছে। সার্ভার রিস্টার্ট করুন।");
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
const explain = (err) => status(err instanceof TypeError
  ? "সার্ভার পাওয়া যাচ্ছে না। server.py চালিয়ে পেজ রিলোড করুন।" : `কাজটি হয়নি: ${err.message}`, true);

async function loadOrders() {
  ({ orders, clicks = {} } = await api("/api/orders"));
  renderCatalog();
  renderLedger();
}
async function start() {
  try {
    const data = await api("/api/products");
    products = data.products;
    $("productErrors").hidden = !data.errors.length;
    $("productErrors").innerHTML = data.errors.map((e) => `<li>${esc(e)}</li>`).join("");
    await loadOrders();
    status(`সার্ভার চালু আছে। পণ্যের ফোল্ডার: ${data.folder}`);
  } catch (err) { explain(err); renderCatalog(); renderLedger(); }
  fillSelects();
  renderCart();
  fillSimulator();
}

// ---- ক্যাটালগ ----
function facts(p) {
  const n = clicks[p.id] || 0;
  if (p.mode === "C") return [
    ["বিক্রির দাম", show(p.price_usd)], ["প্রস্তাবিত দাম", `${show(p.recommended_price_usd)} (${p.target_margin_pct}%)`],
    ["সাপ্লায়ার + শিপিং", show(p.supplier_cost_usd + p.shipping_cost_usd)], ["পেমেন্ট ফি", show(p.fee_usd)],
    ["মোট খরচ", show(p.total_cost_usd)],
    ["নিট লাভ (কর-শুল্কের আগে)", `${show(p.income_usd)} (${p.margin_pct}%)`, p.income_usd >= 0 ? "good" : "bad"]
  ];
  return [
    ...(p.brand_name ? [["ব্র্যান্ড", p.brand_name]] : []),
    ["দাম", show(p.price_usd)], ["কমিশনের হার", `${p.commission_pct}%`],
    ["প্রতি বিক্রিতে আনু. কমিশন", show(p.income_usd), "good"],
    ...(p.discount_code ? [["ডিসকাউন্ট কোড", p.discount_code]] : []),
    ["ক্লিক", n]
  ];
}
function actions(p) {
  if (p.sample) return `<p class="muted small">নমুনা। products.json-এ আসল তথ্য দিয়ে sample: false করুন।</p>`;
  if (p.mode === "C") return `<button type="button" data-cart="${esc(p.id)}">অর্ডারে যোগ করুন</button>`;
  if (!p.url) return `<p class="muted small">products.json-এ লিংক বসান।</p>`;
  return `<a class="button" href="${esc(p.url)}" target="_blank" rel="sponsored noopener" data-click="${esc(p.id)}">${p.mode === "A" ? "Amazon-এ দেখুন" : "ব্র্যান্ডের সাইটে দেখুন"}</a>
    <span class="muted small">Paid link</span>`;
}
function renderCatalog() {
  $("modeTabs").querySelectorAll("button").forEach((b) => {
    b.setAttribute("aria-pressed", b.dataset.mode === mode);
    b.querySelector("span").textContent = `(${products.filter((p) => b.dataset.mode === "ALL" || p.mode === b.dataset.mode).length})`;
  });
  $("modeNote").textContent = MODES[mode].note + (mode === "A" ? " As an Amazon Associate I earn from qualifying purchases." : "");
  $("catalogGrid").innerHTML = products.filter((p) => mode === "ALL" || p.mode === mode).map((p) => `<article class="card">
      <div class="photo">${p.image ? `<img src="/products/${encodeURIComponent(p.image)}" alt="${esc(p.product_name)}" />` : "ছবি নেই"}</div>
      <div class="tags"><span class="tag ${p.mode}">${MODES[p.mode].label}</span>${p.sample ? `<span class="tag sample">নমুনা</span>` : ""}</div>
      <h3>${esc(p.product_name)}</h3>
      <dl class="facts">${facts(p).map(([k, v, c = ""]) => `<div><dt>${k}</dt><dd class="${c}">${esc(v)}</dd></div>`).join("")}</dl>
      ${p.warnings.map((w) => `<p class="pending small">${esc(w)}</p>`).join("")}
      <div class="actions">${actions(p)}</div>
    </article>`).join("") || `<p class="muted">এই মোডে কোনো পণ্য নেই। products.json-এ যোগ করুন।</p>`;
}
$("modeTabs").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b) { mode = b.dataset.mode; renderCatalog(); }
});
async function recordClick(id) {
  try { await api("/api/click", { product_id: id }); await loadOrders(); } catch (err) { explain(err); }
}
$("catalogGrid").addEventListener("click", (e) => {
  const link = e.target.closest("[data-click]");
  const add = e.target.closest("[data-cart]");
  if (link) recordClick(link.dataset.click);
  if (add) changeQty(add.dataset.cart, 1);
});
$("catalogGrid").addEventListener("auxclick", (e) => {
  const link = e.target.closest("[data-click]");
  if (link && e.button === 1) recordClick(link.dataset.click);
});

// ---- সরাসরি অর্ডার ----
function changeQty(id, by) {
  const qty = (cart.get(id) || 0) + by;
  if (qty > 0) cart.set(id, qty); else cart.delete(id);
  renderCart();
}
const cartLines = () => [...cart].map(([id, qty]) => ({ p: byId(id), qty })).filter((l) => l.p?.mode === "C" && !l.p.sample);
function renderCart() {
  store.set("station.cart", Object.fromEntries(cart));
  const lines = cartLines();
  $("cartItems").innerHTML = lines.map(({ p, qty }) => `<div class="cart-line">
      <span>${esc(p.product_name)}<br /><span class="muted small">${show(p.price_usd * qty)}</span></span>
      <span class="qty"><button type="button" class="ghost" data-id="${esc(p.id)}" data-by="-1" aria-label="একটি কমান">−</button>
      ${qty}<button type="button" class="ghost" data-id="${esc(p.id)}" data-by="1" aria-label="একটি বাড়ান">+</button></span>
    </div>`).join("") || `<p class="muted">খালি। Mode C-র একটি পণ্য যোগ করুন।</p>`;
  $("cartTotal").textContent = show(lines.reduce((s, l) => s + l.p.price_usd * l.qty, 0));
  $("logCartBtn").disabled = !lines.length;
}
$("cartItems").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-by]");
  if (b) changeQty(b.dataset.id, Number(b.dataset.by));
});
$("logCartBtn").addEventListener("click", async () => {
  $("logCartBtn").disabled = true;
  try {
    for (const { p, qty } of cartLines()) {
      await api("/api/log-order", { id: newId(), product_id: p.id, qty, region: region() });
      cart.delete(p.id);
    }
    await loadOrders();
  } catch (err) { explain(err); }
  renderCart();
});

// ---- লগ ----
function fillSelects() {
  const options = (list) => list.map((p) => `<option value="${esc(p.id)}">${p.mode} · ${esc(p.product_name)}</option>`).join("");
  const real = products.filter((p) => !p.sample);
  manual.product.innerHTML = options(real) || `<option value="">আগে আসল পণ্য যোগ করুন</option>`;
  manual.querySelector("button").disabled = !real.length;
  $("simSku").innerHTML = options(products.filter((p) => p.mode === "C"));
  syncManual();
}
const manual = $("manualForm");
function syncManual() {
  const p = byId(manual.product.value);
  const click = manual.kind.querySelector("[value=click]");
  click.disabled = p?.mode === "C";
  if (click.disabled) manual.kind.value = "sale";
  manual.price.disabled = manual.kind.value === "click";
  manual.price.value = p && !manual.price.disabled ? p.price_usd : "";
}
manual.addEventListener("change", (e) => { if (["product", "kind"].includes(e.target.name)) syncManual(); });
manual.addEventListener("submit", async (e) => {
  e.preventDefault();
  const button = manual.querySelector("button");
  button.disabled = true;
  const base = { product_id: manual.product.value };
  const count = Number(manual.count.value);
  try {
    if (manual.kind.value === "click") await api("/api/click", { ...base, count, manual: true });
    else await api("/api/log-order", { ...base, id: newId(), qty: count, region: region(), unit_price_usd: manual.price.value || null });
    manual.count.value = 1;
    await loadOrders();
  } catch (err) { explain(err); }
  button.disabled = false;
});

// Webhook-এর EUR অর্ডারে উপরের রেট ব্যবহার হয়; অন্য মুদ্রা মোটে ধরা হয় না।
const grossUsd = (o) => o.gross_usd ?? (o.currency === "EUR" ? o.gross * fxRate() : null);
function renderLedger() {
  const approved = orders.filter((o) => o.status === "approved");
  const sum = (f) => approved.reduce((s, o) => s + (f(o) || 0), 0);
  const skipped = approved.filter((o) => grossUsd(o) == null).length;
  $("summaryBar").innerHTML = `<span class="pending">অপেক্ষমাণ: ${orders.filter((o) => o.status === "pending").length}</span>
    <span class="good">অনুমোদিত: ${approved.length}</span>
    <span>অনুমোদিত বিক্রি: ${money(sum(grossUsd))}</span>
    <span>আনু. আয়: ${money(sum((o) => o.est_income_usd))}</span>
    <span>মোট ক্লিক: ${Object.values(clicks).reduce((s, n) => s + n, 0)}</span>
    ${skipped ? `<span class="pending">USD-তে রূপান্তর হয়নি: ${skipped}</span>` : ""}`;
  $("logRows").innerHTML = orders.slice().reverse().map((o) => `<tr>
      <td>${esc(new Date(o.timestamp).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }))}</td>
      <td>${esc(o.sku)} × ${esc(o.qty)}</td><td>${o.mode ? `${esc(o.mode)} · ` : ""}${esc(o.channel)}</td><td>${esc(o.region)}</td>
      <td class="num">${esc(money(o.gross, o.currency))}</td><td class="num">${esc(money(o.est_income_usd))}</td>
      <td>${o.status === "pending"
        ? `<button type="button" data-id="${esc(o.id)}" data-status="approved">যাচাই করুন</button><button type="button" class="ghost" data-id="${esc(o.id)}" data-status="rejected">বাতিল</button>`
        : `<span class="${o.status === "approved" ? "good" : "bad"}">${STATUS[o.status]}</span>`}</td></tr>`).join("")
    || `<tr><td colspan="7" class="muted">এখনো কোনো বিক্রি নেই।</td></tr>`;
}
async function decide(id, decision) {
  try { await api("/api/decision", { id, status: decision }); await loadOrders(); } catch (err) { explain(err); }
}
let approvalId = null;
$("logRows").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-id]");
  if (!b) return;
  if (b.dataset.status === "rejected") {
    if (confirm("এই এন্ট্রি বাতিল করবেন? পরে বদলানো যাবে না।")) decide(b.dataset.id, "rejected");
    return;
  }
  const o = orders.find((x) => x.id === b.dataset.id);
  approvalId = o.id;
  const dialog = $("approvalDialog");
  dialog.querySelector("form").reset();
  dialog.returnValue = "";
  $("approvalTarget").textContent = `${o.sku} × ${o.qty}, ${money(o.gross, o.currency)}, ${o.region}`;
  dialog.showModal();
});
$("approvalDialog").addEventListener("close", (e) => {
  if (e.target.returnValue === "approved") decide(approvalId, "approved");
});
$("exportJsonBtn").addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ orders, clicks }, null, 2)], { type: "application/json" }));
  a.download = "station_orders.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// ---- সিমুলেটর ----
function simulate(v, isEU) {
  const t = v.tax / 100;
  const charged = isEU ? v.price : v.price * (1 + t);    // ক্রেতা মোট যা দেন
  const net = isEU ? v.price / (1 + t) : v.price;         // কর বাদে আপনার আয়
  const fee = charged * (v.feePct / 100) + v.feeFixed;
  const reserve = net * (v.returns / 100);
  const beforeAds = net - v.cost - v.shipping - v.duty - fee - reserve;
  const profit = beforeAds - v.ads;
  // দামের প্রতি ১ এককে হাতে থাকে:
  const keep = (isEU ? 1 / (1 + t) : 1) * (1 - v.returns / 100) - (isEU ? 1 : 1 + t) * (v.feePct / 100);
  const fixed = v.cost + v.shipping + v.duty + v.feeFixed + v.ads;
  return { tax: charged - net, net, fee, reserve, profit, margin: net ? (profit / net) * 100 : 0, beforeAds, breakEven: keep > 0 ? fixed / keep : null };
}
const form = $("simForm");
function fillSimulator() {
  const r = REGIONS[region()];
  const p = byId(form.sku.value);
  $("taxLabel").textContent = r.taxLabel;
  for (const k of ["tax", "duty", "returns", "ads"]) form[k].value = r[k];
  const values = p ? { price: p.price_usd, cost: p.supplier_cost_usd, shipping: p.shipping_cost_usd, feeFixed: p.payment_fee_fixed_usd } : {};
  for (const k of ["price", "cost", "shipping", "feeFixed"]) form[k].value = values[k] == null ? "" : +local(values[k]).toFixed(2);
  form.feePct.value = p ? p.payment_fee_pct : "";
  renderSimulator();
}
function renderSimulator() {
  const names = ["price", "cost", "shipping", "duty", "tax", "feePct", "feeFixed", "returns", "ads"];
  const v = Object.fromEntries(names.map((k) => [k, Math.max(0, Number(form[k].value) || 0)]));
  const s = simulate(v, region() === "EU");
  const c = currency();
  const tone = s.profit >= 0 ? "good" : "bad";
  const rows = [
    ["কর (আপনার আয় নয়)", money(s.tax, c)], ["কর বাদে আয়", money(s.net, c)],
    ["পেমেন্ট ফি", money(s.fee, c)], ["রিটার্ন রিজার্ভ", money(s.reserve, c)],
    ["নিট লাভ", money(s.profit, c), `main ${tone}`], ["নিট মার্জিন", `${s.margin.toFixed(1)}%`, tone],
    ["ব্রেক-ইভেন দাম", money(s.breakEven, c)], ["সর্বোচ্চ বিজ্ঞাপন খরচ", money(Math.max(0, s.beforeAds), c)]
  ];
  $("simResult").innerHTML = rows.map(([k, val, cls = ""]) => `<div class="${cls}"><dt>${k}</dt><dd>${val}</dd></div>`).join("");
}

// ---- শুরু ----
$("fxInput").value = store.get("station.fx", 1.08);
$("regionSelect").value = store.get("station.region", "US") === "EU" ? "EU" : "US";
const redraw = () => { renderCatalog(); renderCart(); renderLedger(); fillSimulator(); };
$("fxInput").addEventListener("input", () => { if (Number($("fxInput").value) > 0) { store.set("station.fx", fxRate()); redraw(); } });
$("regionSelect").addEventListener("change", () => { store.set("station.region", region()); redraw(); });
form.addEventListener("submit", (e) => e.preventDefault());
form.addEventListener("input", (e) => (e.target.name === "sku" ? fillSimulator() : renderSimulator()));
start();
