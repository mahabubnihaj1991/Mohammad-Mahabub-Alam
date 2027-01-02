"""Master Station: local static server + order log + signed Shopify webhook receiver.

Run:  python server.py        (Python 3.8+, no extra packages)
Binds to 127.0.0.1 only. Never logs in anywhere, charges cards, or sends payouts.
"""
import base64
import csv
import hashlib
import hmac
import io
import json
import math
import os
import posixpath
import re
import threading
import uuid
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(BASE_DIR, "orders_log.jsonl")  # source of truth, append-only
CSV_FILE = os.path.join(BASE_DIR, "order_log.csv")  # readable copy, rewritten after each change
IMAGE_TYPES = (".png", ".jpg", ".jpeg", ".webp", ".gif")
PORT = int(os.environ.get("STATION_PORT", "8080"))
WEBHOOK_SECRET = os.environ.get("SHOPIFY_WEBHOOK_SECRET", "")
MAX_BODY = 1_000_000
PUBLIC_FILES = {"/", "/index.html", "/styles.css", "/app.js"}
REGIONS = {"US", "EU", "OTHER"}
EU_COUNTRIES = set(
    "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split()
)
LOCK = threading.Lock()


class BadRequest(ValueError):
    pass


# ---- products ----
def products_dir():
    """Nearest "products" folder holding products.json, looking here and up to 4 levels above."""
    if os.environ.get("STATION_PRODUCTS_DIR"):
        return os.path.abspath(os.environ["STATION_PRODUCTS_DIR"])
    folder = BASE_DIR
    for _ in range(5):
        candidate = os.path.join(folder, "products")
        if os.path.isfile(os.path.join(candidate, "products.json")):
            return candidate
        folder = os.path.dirname(folder)
    return os.path.join(BASE_DIR, "products")


def find_image(folder, wanted):
    """Exact file name first, then any image with the same name before its first dot."""
    try:
        images = sorted(n for n in os.listdir(folder) if n.lower().endswith(IMAGE_TYPES))
    except OSError:
        return None
    name = os.path.basename(str(wanted or "").replace("\\", "/"))
    if not name:
        return None
    for image in images:
        if image.lower() == name.lower():
            return image
    stem = name.split(".")[0].lower()
    return next((i for i in images if i.split(".")[0].lower() == stem), None)


def percent(value, name):
    result = number(value, name)
    if result >= 100:
        raise BadRequest(f"{name} must be below 100")
    return result


def mode_c_costs(p, price):
    """Fee is charged on the selling price, so it is recalculated for each price."""
    fee = price * p["payment_fee_pct"] / 100 + p["payment_fee_fixed_usd"]
    total = p["supplier_cost_usd"] + p["shipping_cost_usd"] + fee
    return fee, total, price - total


def load_product(raw, position, folder):
    if not isinstance(raw, dict):
        raise BadRequest("each product must be an object { }")
    mode = str(raw.get("mode", "")).strip().upper()
    if mode not in ("A", "B", "C"):
        raise BadRequest("mode must be A, B or C")
    name = text(raw.get("product_name"), "")
    if not name:
        raise BadRequest("product_name is empty")
    p = {
        "id": text(raw.get("id"), f"product-{position}", 60),
        "mode": mode,
        "product_name": name,
        "sample": raw.get("sample") is True,
        "image": find_image(folder, raw.get("image_path") or raw.get("id") or f"product-{position}"),
        "warnings": [],
    }
    if mode == "C":
        for field, default in (
            ("supplier_cost_usd", None), ("shipping_cost_usd", None), ("payment_fee_fixed_usd", 0.30)
        ):
            p[field] = number(raw.get(field, default), field)
        p["payment_fee_pct"] = percent(raw.get("payment_fee_pct", 2.9), "payment_fee_pct")
        p["target_margin_pct"] = percent(raw.get("target_margin_pct", 25), "target_margin_pct")
        keep = 1 - (p["target_margin_pct"] + p["payment_fee_pct"]) / 100
        if keep <= 0:
            raise BadRequest("target_margin_pct + payment_fee_pct must be below 100")
        # Same as total_cost / (1 - target), solved for a fee that depends on the price.
        base = p["supplier_cost_usd"] + p["shipping_cost_usd"] + p["payment_fee_fixed_usd"]
        p["recommended_price_usd"] = math.ceil(base / keep * 100 - 1e-6) / 100
        price = number(raw.get("selling_price_usd"), "selling_price_usd", False)
        p["price_usd"] = price or p["recommended_price_usd"]
        fee, total, net = mode_c_costs(p, p["price_usd"])
        p["fee_usd"], p["total_cost_usd"] = round(fee, 2), round(total, 2)
        p["income_usd"] = round(net, 2)
        p["margin_pct"] = round(net / p["price_usd"] * 100, 1) if p["price_usd"] else 0
        return p

    price_field = "amazon_price_usd" if mode == "A" else "selling_price_usd"
    url_field = "affiliate_url" if mode == "A" else "referral_url"
    pct_field = "estimated_commission_pct" if mode == "A" else "commission_pct"
    p["price_usd"] = number(raw.get(price_field), price_field)
    p["commission_pct"] = percent(raw.get(pct_field, 3 if mode == "A" else None), pct_field)
    p["income_usd"] = round(p["price_usd"] * p["commission_pct"] / 100, 2)
    p["url"] = str(raw.get(url_field) or "").strip()
    if mode == "B":
        p["brand_name"] = text(raw.get("brand_name"), "")
        p["discount_code"] = text(raw.get("discount_code"), "", 60)
    if p["url"]:
        parts = urlsplit(p["url"])
        host = (parts.hostname or "").lower()
        if parts.scheme != "https" or not host:
            raise BadRequest(f"{url_field} must start with https://")
        if mode == "A":
            # Short links hide their tag. Only Amazon can register names under .amazon.
            short = host in ("amzn.to", "a.co") or host.endswith(".amazon")
            if not short and not re.search(r"(^|\.)amazon\.(com|[a-z]{2}|com?\.[a-z]{2})$", host):
                raise BadRequest("affiliate_url must be an Amazon link")
            if not short and not re.search(r"(^|&)tag=[^&]+", parts.query):
                p["warnings"].append("লিংকে tag= নেই, তাই কমিশন নাও আসতে পারে")
    return p


def load_products():
    folder = products_dir()
    path = os.path.join(folder, "products.json")
    try:
        with open(path, encoding="utf-8-sig") as f:  # Notepad may add a BOM
            data = json.load(f)
        items = data["products"]
        if not isinstance(items, list):
            raise TypeError
    except FileNotFoundError:
        return [], [f"ফাইল নেই: {path}"]
    except json.JSONDecodeError as e:
        return [], [f"products.json-এর {e.lineno} নম্বর লাইনের কাছে লেখার ভুল আছে ({e.msg})"]
    except (KeyError, TypeError):
        return [], ['products.json-এ "products": [ ... ] তালিকা নেই']
    except (OSError, UnicodeDecodeError) as e:
        return [], [f"products.json পড়া যায়নি: {e}"]
    products, errors, seen = [], [], set()
    for position, raw in enumerate(items, 1):
        try:
            product = load_product(raw, position, folder)
            if product["id"] in seen:
                raise BadRequest(f"duplicate id {product['id']}")
            seen.add(product["id"])
            products.append(product)
        except BadRequest as e:
            errors.append(f"{position} নম্বর পণ্য বাদ পড়েছে: {e}")
    return products, errors


def real_product(product_id):
    product = next((p for p in load_products()[0] if p["id"] == product_id), None)
    if not product:
        raise BadRequest("product_id not found in products.json")
    if product["sample"]:
        raise BadRequest("sample products cannot be logged")
    return product


def csv_text(header, rows):
    def safe(value):  # stop Excel from running a text cell as a formula
        return "'" + value if isinstance(value, str) and re.match(r"[=+\-@\t\r]", value) else value

    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\r\n")
    writer.writerow(header)
    writer.writerows([safe(v) for v in row] for row in rows)
    return out.getvalue()


def shopify_csv():
    """Draft-only import file. Only Mode C items: A and B are sold by someone else."""
    items = [p for p in load_products()[0] if p["mode"] == "C"]
    items = [p for p in items if not p["sample"]] or items
    header = ["Title", "URL handle", "Published on online store", "Status", "SKU",
              "Option1 name", "Option1 value", "Price", "Cost per item"]
    return csv_text(header, [
        [p["product_name"], re.sub(r"[^a-z0-9]+", "-", p["id"].lower()).strip("-"), "false", "draft",
         p["id"], "Title", "Default Title", f"{p['price_usd']:.2f}", f"{p['supplier_cost_usd']:.2f}"]
        for p in items
    ])


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def number(value, name, required=True):
    """A finite, non-negative number, or None when optional and missing."""
    if value is None and not required:
        return None
    try:
        result = float(value)
    except (TypeError, ValueError):
        raise BadRequest(f"{name} must be a number")
    if isinstance(value, bool) or not math.isfinite(result) or result < 0:
        raise BadRequest(f"{name} must be a non-negative number")
    return round(result, 6)


def text(value, default, limit=120):
    return str(value if value not in (None, "") else default)[:limit]


def to_usd(amount, currency, fx):
    if amount is None:
        return None
    if currency == "USD":
        return round(amount, 2)
    return round(amount * fx, 2) if currency == "EUR" and fx else None


def read_events():
    if not os.path.exists(LOG_FILE):
        return []
    events = []
    with open(LOG_FILE, encoding="utf-8") as f:
        for line_no, line in enumerate(f, 1):
            if line.strip():
                try:
                    events.append(json.loads(line))
                except json.JSONDecodeError:
                    print(f"WARNING: skipped damaged line {line_no} in orders_log.jsonl")
    return events


def read_orders():
    """Replay the append-only log: orders first, then the human decisions on them."""
    orders = {}
    for event in read_events():
        if event.get("type") == "order":
            orders.setdefault(event["id"], dict(event, status="pending"))
        elif event.get("type") == "decision" and event.get("id") in orders:
            orders[event["id"]].update(status=event["status"], decided_at=event["timestamp"])
    return orders


LOG_COLUMNS = ["type", "id", "timestamp", "mode", "channel", "sku", "qty", "region", "currency",
               "gross", "est_income_usd", "status", "decided_at"]


def order_log_csv():
    orders = read_orders()
    rows = []
    for event in read_events():
        if event.get("type") == "order" and event["id"] in orders:
            rows.append(orders.pop(event["id"]))
        elif event.get("type") == "click":
            rows.append(event)
    return csv_text(LOG_COLUMNS, [[row.get(c, "") for c in LOG_COLUMNS] for row in rows])


def append_event(event):
    with open(LOG_FILE, "a", encoding="utf-8") as f:
        f.write(json.dumps(event, ensure_ascii=False) + "\n")
    try:
        with open(CSV_FILE, "w", encoding="utf-8-sig", newline="") as f:
            f.write(order_log_csv())
    except OSError:  # open in Excel: nothing is lost, the next change rewrites it
        print("WARNING: order_log.csv is open in another program and was not updated")


def save_order(record):
    """Save once per id, so retries and webhook redeliveries do not double-count."""
    with LOCK:
        existing = read_orders().get(record["id"])
        if existing:
            return existing, False
        append_event(record)
        return dict(record, status="pending"), True


def order_from_product(p):
    """Figures come from products.json on disk, not from the browser."""
    product = real_product(p.get("product_id"))
    region = text(p.get("region"), "US")
    if region not in REGIONS:
        raise BadRequest("region must be US, EU or OTHER")
    qty = number(p.get("qty", 1), "qty")
    if qty < 1 or qty != int(qty):
        raise BadRequest("qty must be a whole number of 1 or more")
    price = number(p.get("unit_price_usd"), "unit_price_usd", False)
    price = product["price_usd"] if price is None else price
    if product["mode"] == "C":
        income = mode_c_costs(product, price)[2]
    else:
        income = price * product["commission_pct"] / 100
    gross = round(price * qty, 2)
    return {
        "type": "order",
        "id": text(p.get("id"), uuid.uuid4(), 80),
        "timestamp": now(),
        "mode": product["mode"],
        "channel": {"A": "amazon_affiliate", "B": "brand_partner", "C": "direct_order"}[product["mode"]],
        "sku": product["id"],
        "qty": int(qty),
        "region": region,
        "currency": "USD",
        "gross": gross,
        "gross_usd": gross,
        "est_income_usd": round(income * qty, 2),
    }


def click_event(p):
    product = real_product(p.get("product_id"))
    if product["mode"] == "C":
        raise BadRequest("Mode C products have no outbound link")
    count = number(p.get("count", 1), "count")
    if not 1 <= count <= 100000 or count != int(count):
        raise BadRequest("count must be a whole number from 1 to 100000")
    return {
        "type": "click",
        "id": str(uuid.uuid4()),
        "timestamp": now(),
        "mode": product["mode"],
        "channel": "manual_click" if p.get("manual") is True else "station_click",
        "sku": product["id"],
        "qty": int(count),
    }


def click_totals():
    totals = {}
    for event in read_events():
        if event.get("type") == "click":
            totals[event["sku"]] = totals.get(event["sku"], 0) + event["qty"]
    return totals


def order_from_station(p):
    region = text(p.get("region"), "US")
    if region not in REGIONS:
        raise BadRequest("region must be US, EU or OTHER")
    # "gross_usd" / "est_commission_usd" are still accepted for plain USD callers.
    legacy = "gross" not in p
    currency = "USD" if legacy else text(p.get("currency"), "USD", 3).upper()
    gross = number(p.get("gross_usd") if legacy else p["gross"], "gross")
    comm = number(
        p.get("est_commission_usd") if legacy else p.get("est_commission"), "est_commission", False
    )
    fx = number(p.get("fx_eur_usd"), "fx_eur_usd", False)
    return {
        "type": "order",
        "id": text(p.get("id"), uuid.uuid4(), 80),
        "timestamp": now(),
        "channel": text(p.get("channel"), "shopify_preview"),
        "sku": text(p.get("sku"), "UNKNOWN"),
        "qty": number(p.get("qty", 1), "qty"),
        "region": region,
        "currency": currency,
        "gross": gross,
        "est_commission": comm,
        "fx_eur_usd": fx,
        "gross_usd": to_usd(gross, currency, fx),
        "est_income_usd": to_usd(comm, currency, fx),
    }


def order_from_shopify(p):
    """Keep only what reporting needs. No customer name, email or address is stored."""
    if p.get("id") is None:
        raise BadRequest("order id missing")
    items = [i for i in (p.get("line_items") or []) if isinstance(i, dict)]
    country = str((p.get("shipping_address") or {}).get("country_code") or "").upper()
    currency = text(p.get("currency"), "USD", 3).upper()
    gross = number(p.get("total_price"), "total_price")
    return {
        "type": "order",
        "id": f"shopify-{p['id']}",
        "timestamp": now(),
        "channel": "shopify_webhook_test" if p.get("test") else "shopify_webhook",
        "sku": text("+".join(str(i.get("sku") or "NO-SKU") for i in items), "UNKNOWN"),
        "qty": sum(number(i.get("quantity", 0), "quantity") for i in items),
        "region": "US" if country == "US" else "EU" if country in EU_COUNTRIES else "OTHER",
        "currency": currency,
        "gross": gross,
        "est_commission": None,
        "fx_eur_usd": None,
        "gross_usd": to_usd(gross, currency, None),
        "est_income_usd": None,
    }


class StationHandler(SimpleHTTPRequestHandler):
    # Explicit types: some Windows registries map .js to text/plain.
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE_DIR, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def _is_local(self):
        """Stops other websites open in the browser from reading or writing the log."""
        hosts = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}
        origin = self.headers.get("Origin")
        return self.headers.get("Host") in hosts and (
            origin is None or origin in {f"http://{h}" for h in hosts}
        )

    def do_GET(self):
        if not self._is_local():
            return self._send_json(403, {"error": "Local access only"})
        path = urlsplit(self.path).path
        if path == "/api/orders":
            with LOCK:
                orders, clicks = list(read_orders().values()), click_totals()
            return self._send_json(200, {"orders": orders, "clicks": clicks})
        if path == "/api/products":
            products, errors = load_products()
            return self._send_json(
                200, {"products": products, "errors": errors, "folder": products_dir()}
            )
        if path == "/api/order_log.csv":
            with LOCK:
                content = order_log_csv()
            return self._send_file(content, "order_log.csv")
        if path == "/api/shopify_draft_products.csv":
            return self._send_file(shopify_csv(), "shopify_draft_products.csv")
        super().do_GET()

    def do_HEAD(self):
        if not self._is_local():
            return self._send_json(403, {"error": "Local access only"})
        super().do_HEAD()

    def send_head(self):
        # Allowlist: the order log, source files and .git are never served.
        path = posixpath.normpath(unquote(urlsplit(self.path).path))
        if re.fullmatch(r"/products/[^/\\:]+", path) and path.lower().endswith(IMAGE_TYPES):
            return self._open_image(os.path.join(products_dir(), path.split("/")[-1]))
        asset = path.startswith("/assets/") and "\\" not in path and "/." not in path
        if path not in PUBLIC_FILES and not asset:
            self.send_error(404)
            return None
        return super().send_head()

    def _open_image(self, path):
        try:
            f = open(path, "rb")
        except OSError:
            self.send_error(404)
            return None
        self.send_response(200)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Content-Length", str(os.fstat(f.fileno()).st_size))
        self.end_headers()
        return f

    def list_directory(self, path):
        self.send_error(404)
        return None

    def do_POST(self):
        path = urlsplit(self.path).path
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            length = -1
        if not 0 <= length <= MAX_BODY:
            self.close_connection = True
            return self._send_json(413, {"error": "Body too large or invalid length"})
        raw = self.rfile.read(length)

        if path == "/api/webhook/shopify":
            # Authenticated by signature, not by Host, because it arrives via a tunnel.
            if not WEBHOOK_SECRET:
                return self._send_json(503, {"error": "SHOPIFY_WEBHOOK_SECRET is not set"})
            digest = hmac.new(WEBHOOK_SECRET.encode(), raw, hashlib.sha256).digest()
            sent = self.headers.get("X-Shopify-Hmac-Sha256", "")
            if not hmac.compare_digest(base64.b64encode(digest), sent.encode("utf-8")):
                return self._send_json(401, {"error": "Bad signature"})
        elif not self._is_local():
            return self._send_json(403, {"error": "Local access only"})
        elif self.headers.get_content_type() != "application/json":
            return self._send_json(415, {"error": "Send application/json"})

        try:
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict):
                raise BadRequest("JSON object expected")
            if path == "/api/log-order":
                build = order_from_product if "product_id" in payload else order_from_station
                record, created = save_order(build(payload))
            elif path == "/api/click":
                record, created = click_event(payload), True
                with LOCK:
                    append_event(record)
            elif path == "/api/webhook/shopify":
                record, created = save_order(order_from_shopify(payload))
            elif path == "/api/decision":
                return self._decide(payload)
            else:
                return self._send_json(404, {"error": "Not found"})
        except BadRequest as e:
            return self._send_json(400, {"error": str(e)})
        except (ValueError, AttributeError, TypeError):
            return self._send_json(400, {"error": "Invalid JSON"})
        self._send_json(200, {"status": "saved" if created else "duplicate", "record": record})

    def _decide(self, payload):
        status = payload.get("status")
        if status not in ("approved", "rejected"):
            raise BadRequest("status must be approved or rejected")
        with LOCK:
            order = read_orders().get(payload.get("id"))
            if not order:
                return self._send_json(404, {"error": "Order not found"})
            if order["status"] != "pending":
                return self._send_json(409, {"error": "Already decided", "record": order})
            event = {"type": "decision", "id": order["id"], "status": status, "timestamp": now()}
            append_event(event)
        order.update(status=status, decided_at=event["timestamp"])
        self._send_json(200, {"status": "saved", "record": order})

    def _send_file(self, content, name):
        body = content.encode("utf-8-sig" if name == "order_log.csv" else "utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="{name}"')
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, code, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)


if __name__ == "__main__":
    print(f"Master Station running at http://localhost:{PORT}  (Ctrl+C to stop)", flush=True)
    print(f"Products folder: {products_dir()}", flush=True)
    print(f"Shopify webhook: {'ON' if WEBHOOK_SECRET else 'OFF (no secret set)'}", flush=True)
    try:
        ThreadingHTTPServer(("127.0.0.1", PORT), StationHandler).serve_forever()
    except KeyboardInterrupt:
        print("Stopped.")
