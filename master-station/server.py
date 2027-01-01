"""Master Station: local static server + order log + signed Shopify webhook receiver.

Run:  python server.py        (Python 3.8+, no extra packages)
Binds to 127.0.0.1 only. Never logs in anywhere, charges cards, or sends payouts.
"""
import base64
import hashlib
import hmac
import json
import math
import os
import posixpath
import threading
import uuid
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(BASE_DIR, "orders_log.jsonl")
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


def append_event(event):
    with open(LOG_FILE, "a", encoding="utf-8") as f:
        f.write(json.dumps(event, ensure_ascii=False) + "\n")


def save_order(record):
    """Save once per id, so retries and webhook redeliveries do not double-count."""
    with LOCK:
        existing = read_orders().get(record["id"])
        if existing:
            return existing, False
        append_event(record)
        return dict(record, status="pending"), True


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
        "est_commission_usd": to_usd(comm, currency, fx),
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
        "est_commission_usd": None,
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
        if urlsplit(self.path).path == "/api/orders":
            with LOCK:
                orders = list(read_orders().values())
            return self._send_json(200, {"orders": orders})
        super().do_GET()

    def do_HEAD(self):
        if not self._is_local():
            return self._send_json(403, {"error": "Local access only"})
        super().do_HEAD()

    def send_head(self):
        # Allowlist: the order log, source files and .git are never served.
        path = posixpath.normpath(unquote(urlsplit(self.path).path))
        asset = path.startswith("/assets/") and "\\" not in path and "/." not in path
        if path not in PUBLIC_FILES and not asset:
            self.send_error(404)
            return None
        return super().send_head()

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
                record, created = save_order(order_from_station(payload))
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
    print(f"Shopify webhook: {'ON' if WEBHOOK_SECRET else 'OFF (no secret set)'}", flush=True)
    try:
        ThreadingHTTPServer(("127.0.0.1", PORT), StationHandler).serve_forever()
    except KeyboardInterrupt:
        print("Stopped.")
