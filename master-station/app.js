// ---- এখানে আপনার পণ্য বসান। দাম, খরচ ও কমিশনের হার সব উদাহরণ। ----
// source "shopify": নিজের স্টোরের পণ্য, কার্টে যায়।
// source "amazon" : শুধু অ্যাফিলিয়েট রেফারেন্স, কার্টে যায় না। amazonUrl-এ SiteStripe-এর লিংক দিন।
const PRODUCTS = [
  {
    sku: "KIT-MUG-01", title: "Insulated Travel Mug", source: "shopify",
    img: "assets/product-1.png", commRate: 0.15,
    US: { price: 24.0, cost: 7.0, shipping: 5.0 },
    EU: { price: 22.5, cost: 6.5, shipping: 4.5 }
  },
  {
    sku: "HOME-ORG-02", title: "Modular Desk Organizer", source: "amazon",
    img: "assets/product-2.png", commRate: 0.04, amazonUrl: "",
    US: { price: 29.0 }, EU: { price: 27.0 }
  },
  {
    sku: "TRV-BAG-03", title: "Compact Cable Pouch", source: "shopify",
    img: "assets/product-3.png", commRate: 0.18,
    US: { price: 19.0, cost: 4.5, shipping: 4.0 },
    EU: { price: 18.0, cost: 4.2, shipping: 3.8 }
  }
];
const SOURCES = {
  shopify: { label: "Shopify Supplier", channel: "shopify_preview" },
  amazon: { label: "Amazon Affiliate (Ref)", channel: "amazon_affiliate" }
};
// EU শুল্ক: ≤€150 চালানে প্রতি আইটেমে €3 (১ জুলাই ২০২৬ থেকে)। US শুল্ক পণ্যভেদে আলাদা, এটি উদাহরণ।
const REGIONS = {
  US: { currency: "USD", taxLabel: "সেলস ট্যাক্স % (দামের উপরে যোগ)", tax: 0, duty: 1.5, feePct: 2.9, feeFixed: 0.3, returns: 3, ads: 4 },
  EU: { currency: "EUR", taxLabel: "VAT % (দামের ভেতরে ধরা)", tax: 21, duty: 3, feePct: 2.9, feeFixed: 0.25, returns: 5, ads: 4 }
};
const STATUS = { pending: "অপেক্ষমাণ", approved: "অনুমোদিত", rejected: "বাতিল" };

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (n, currency) => {
  if (n == null) return "—";
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(n); }
  catch { return `${n.toFixed(2)} ${currency}`; }
};
const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage off */ } }
};

const cart = new Map(Object.entries(store.get("station.cart", {})));
let orders = [];
let localOrders = store.get("station.localOrders", []); // সার্ভার বন্ধ থাকলে এখানে জমে
let online = false;

const region = () => $("regionSelect").value;
const currency = () => REGIONS[region()].currency;
const fxRate = () => { const n = Number($("fxInput").value); return n > 0 ? n : null; };
const newId = () => `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// ---- ক্যাটালগ ও কার্ট ----
function renderCatalog() {
  $("catalogGrid").innerHTML = PRODUCTS.map((p) => {
    const price = p[region()].price;
    const amazon = p.source === "amazon";
    const link = /^https:\/\//.test(p.amazonUrl || "")
      ? `<a href="${esc(p.amazonUrl)}" target="_blank" rel="sponsored noopener">Amazon-এ দেখুন (paid link)</a>`
      : `<span class="muted small">app.js-এ amazonUrl বসান</span>`;
    return `<article class="card">
      <div class="photo"><img src="${esc(p.img)}" alt="${esc(p.title)}" /></div>
      <span class="tag ${p.source}">${SOURCES[p.source].label}</span>
      <div><h3>${esc(p.title)}</h3><p class="muted small">${esc(p.sku)}</p></div>
      <div>${amazon ? "পরিকল্পনার দাম" : "দাম"}: <strong>${money(price, currency())}</strong><br />
        <span class="muted small">আনু. কমিশন ${money(price * p.commRate, currency())} (${+(p.commRate * 100).toFixed(1)}%)</span></div>
      <div class="actions">${amazon ? link : ""}
        <button type="button" data-sku="${esc(p.sku)}">${amazon ? "রিপোর্ট করা বিক্রি লগ করুন" : "কার্টে যোগ করুন"}</button></div>
    </article>`;
  }).join("");
  $("catalogGrid").querySelectorAll("img").forEach((img) => {
    const missing = () => { img.parentElement.textContent = `${img.getAttribute("src")} বসান`; };
    if (img.complete && !img.naturalWidth) missing(); else img.addEventListener("error", missing);
  });
}

$("catalogGrid").addEventListener("click", async (e) => {
  const button = e.target.closest("button[data-sku]");
  if (!button) return;
  const p = PRODUCTS.find((x) => x.sku === button.dataset.sku);
  if (p.source === "amazon") {
    button.disabled = true;
    await logOrder(p, 1);
    button.disabled = false;
  } else changeQty(p.sku, 1);
});

function changeQty(sku, by) {
  const qty = (cart.get(sku) || 0) + by;
  if (qty > 0) cart.set(sku, qty); else cart.delete(sku);
  renderCart();
}

const cartLines = () => [...cart]
  .map(([sku, qty]) => ({ p: PRODUCTS.find((x) => x.sku === sku && x.source === "shopify"), qty }))
  .filter((l) => l.p);

function renderCart() {
  store.set("station.cart", Object.fromEntries(cart));
  const lines = cartLines();
  $("cartItems").innerHTML = lines.map(({ p, qty }) => `<div class="cart-line">
      <span>${esc(p.title)}<br /><span class="muted small">${money(p[region()].price * qty, currency())}</span></span>
      <span class="qty"><button type="button" class="ghost" data-sku="${esc(p.sku)}" data-by="-1" aria-label="${esc(p.title)} একটি কমান">−</button>
      ${qty}<button type="button" class="ghost" data-sku="${esc(p.sku)}" data-by="1" aria-label="${esc(p.title)} একটি বাড়ান">+</button></span>
    </div>`).join("") || `<p class="muted">কার্ট খালি। একটি Shopify পণ্য যোগ করুন।</p>`;
  $("cartTotal").textContent = money(lines.reduce((s, l) => s + l.p[region()].price * l.qty, 0), currency());
  $("logCartBtn").disabled = !lines.length;
}

$("cartItems").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-by]");
  if (b) changeQty(b.dataset.sku, Number(b.dataset.by));
});

$("logCartBtn").addEventListener("click", async () => {
  const lines = cartLines();
  cart.clear();
  renderCart();
  for (const { p, qty } of lines) await logOrder(p, qty);
});

// ---- সার্ভার ও লগ ----
async function api(path, body) {
  const res = await fetch(path, body && {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { rejected: true });
  return data;
}

async function logOrder(p, qty) {
  const gross = +(p[region()].price * qty).toFixed(2);
  const comm = +(gross * p.commRate).toFixed(2);
  const fx = fxRate();
  const usd = (n) => (currency() === "USD" ? n : fx ? +(n * fx).toFixed(2) : null);
  localOrders.push({
    id: newId(), timestamp: new Date().toISOString(), channel: SOURCES[p.source].channel,
    sku: p.sku, qty, region: region(), currency: currency(), gross, est_commission: comm,
    fx_eur_usd: fx, gross_usd: usd(gross), est_commission_usd: usd(comm), status: "pending"
  });
  store.set("station.localOrders", localOrders);
  await refresh();
}

// ব্রাউজারে জমে থাকা এন্ট্রি সার্ভারে পাঠায়। একই id দুবার গেলেও একবারই গোনা হয়।
let refreshing = Promise.resolve();
function refresh() {
  refreshing = refreshing.then(async () => {
    let problem = "";
    try {
      for (const o of [...localOrders]) {
        try {
          await api("/api/log-order", o);
          if (o.status !== "pending") await api("/api/decision", { id: o.id, status: o.status });
        } catch (err) {
          if (!err.rejected) throw err;
          if (err.message !== "Already decided") { problem = err.message; continue; }
        }
        localOrders = localOrders.filter((x) => x.id !== o.id);
        store.set("station.localOrders", localOrders);
      }
      orders = (await api("/api/orders")).orders;
      online = true;
    } catch { online = false; }
    $("serverStatus").className = online && !problem ? "status" : "status warn";
    $("serverStatus").textContent = problem ? `সার্ভার একটি এন্ট্রি নেয়নি: ${problem}`
      : online ? "সার্ভার চালু আছে। লগ orders_log.jsonl ফাইলে জমা হচ্ছে।"
      : "সার্ভার পাওয়া যাচ্ছে না। এন্ট্রি শুধু এই ব্রাউজারে জমছে; python server.py চালিয়ে পেজ রিলোড করুন।";
    renderLedger();
  });
  return refreshing;
}

// সার্ভারের EUR এন্ট্রিতে রেট না থাকলে (webhook) উপরের বর্তমান রেট ব্যবহার হয়।
function asUsd(o, field) {
  if (o[`${field}_usd`] != null) return o[`${field}_usd`];
  if (o[field] == null || o.currency !== "EUR" || !fxRate()) return null;
  return o[field] * fxRate();
}

const allOrders = () => {
  const ids = new Set(orders.map((o) => o.id));
  return [...orders, ...localOrders.filter((o) => !ids.has(o.id))];
};

function renderLedger() {
  const all = allOrders();
  const approved = all.filter((o) => o.status === "approved");
  const sum = (field) => approved.reduce((s, o) => s + (asUsd(o, field) || 0), 0);
  const unconverted = approved.filter((o) => asUsd(o, "gross") == null).length;
  $("summaryBar").innerHTML = `<span class="pending">অপেক্ষমাণ: ${all.filter((o) => o.status === "pending").length}</span>
    <span class="good">অনুমোদিত: ${approved.length}</span>
    <span>অনুমোদিত গ্রস: ${money(sum("gross"), "USD")}</span>
    <span>আনু. কমিশন: ${money(sum("est_commission"), "USD")}</span>
    ${unconverted ? `<span class="pending">USD-তে রূপান্তর হয়নি: ${unconverted}</span>` : ""}`;
  $("logRows").innerHTML = all.slice().reverse().map((o) => `<tr>
      <td>${esc(new Date(o.timestamp).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }))}</td>
      <td>${esc(o.sku)} × ${esc(o.qty)}</td><td>${esc(o.channel)}</td><td>${esc(o.region)}</td>
      <td class="num">${esc(money(o.gross, o.currency))}</td><td class="num">${esc(money(o.est_commission, o.currency))}</td>
      <td>${o.status === "pending"
        ? `<button type="button" data-id="${esc(o.id)}" data-status="approved">যাচাই করুন</button><button type="button" class="ghost" data-id="${esc(o.id)}" data-status="rejected">বাতিল</button>`
        : `<span class="${o.status === "approved" ? "good" : "bad"}">${STATUS[o.status]}</span>`}</td></tr>`).join("")
    || `<tr><td colspan="7" class="muted">এখনো কোনো এন্ট্রি নেই।</td></tr>`;
}

async function decide(id, status) {
  const local = localOrders.find((o) => o.id === id);
  if (local) {
    local.status = status;
    store.set("station.localOrders", localOrders);
  } else {
    try { await api("/api/decision", { id, status }); }
    catch (err) {
      await refresh();
      if (online) alert(`সিদ্ধান্ত জমা হয়নি: ${err.message}`);
      return;
    }
  }
  await refresh();
}

let approvalId = null;
$("logRows").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-id]");
  if (!b) return;
  if (b.dataset.status === "rejected") {
    if (confirm("এই এন্ট্রি বাতিল করবেন? পরে বদলানো যাবে না।")) decide(b.dataset.id, "rejected");
    return;
  }
  const o = allOrders().find((x) => x.id === b.dataset.id);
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

// ---- এক্সপোর্ট ----
const COLUMNS = ["id", "timestamp", "channel", "sku", "qty", "region", "currency", "gross", "est_commission", "fx_eur_usd", "gross_usd", "est_commission_usd", "status", "decided_at"];
function csvCell(v) {
  let s = v == null ? "" : String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // Excel যেন ফর্মুলা না ভাবে
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function download(content, type, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$("exportCsvBtn").addEventListener("click", () => {
  const rows = allOrders().map((o) => COLUMNS.map((c) => csvCell(o[c])).join(","));
  download("\uFEFF" + [COLUMNS.join(","), ...rows].join("\r\n"), "text/csv;charset=utf-8", "station_orders.csv");
});
$("exportJsonBtn").addEventListener("click", () =>
  download(JSON.stringify(allOrders(), null, 2), "application/json", "station_orders.json"));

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
  const p = PRODUCTS.find((x) => x.sku === form.sku.value);
  for (const k of ["tax", "duty", "feePct", "feeFixed", "returns", "ads"]) form[k].value = r[k];
  for (const k of ["price", "cost", "shipping"]) form[k].value = p[region()][k];
  $("taxLabel").textContent = r.taxLabel;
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
$("simSku").innerHTML = PRODUCTS.filter((p) => p.source === "shopify")
  .map((p) => `<option value="${esc(p.sku)}">${esc(p.title)}</option>`).join("");
$("fxInput").value = store.get("station.fx", 1.08);
$("regionSelect").value = store.get("station.region", "US") === "EU" ? "EU" : "US";

$("fxInput").addEventListener("input", () => { if (fxRate()) store.set("station.fx", fxRate()); renderLedger(); });
$("regionSelect").addEventListener("change", () => {
  store.set("station.region", region());
  renderCatalog(); renderCart(); fillSimulator();
});
form.addEventListener("submit", (e) => e.preventDefault());
form.addEventListener("input", (e) => (e.target.name === "sku" ? fillSimulator() : renderSimulator()));

renderCatalog(); renderCart(); fillSimulator(); refresh();
