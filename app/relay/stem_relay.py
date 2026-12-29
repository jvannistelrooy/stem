"""Stem relay: receives reports from Stem soil sensors and serves them to the iOS app.

Why it exists: the sensor sleeps ~99.9 % of the time and only switches Wi-Fi on to *push* a
report (HTTPS POST JSON, firmware net.cpp). A phone can never reach it directly. This relay is
the always-on mailbox in between:

    sensor --POST /api/stem (X-Device-Token)--> relay (SQLite) <--GET /api/v1/... (app key)-- iOS app
                                                  |
                                                  +--APNs push--> iPhone ("Monstera needs water")

Point the sensor's "Endpoint URL" at <public url>/api/stem and give it a device token issued by this relay (the
iOS app does both during setup). Sensors only talk HTTPS (firmware 1.7.0+): run this behind Caddy (docker-compose.yml)
or, on a home network without a domain name, with its own certificate: `python stem_relay.py` (see lan_tls.py).

Firmware updates: files made by the firmware's tools/sign_firmware.py in DATA_DIR/firmware are offered to sensors in
the reply to their report. The sensor checks the signature itself; the relay can't make it install anything else.

Configuration (environment variables):
    STEM_DATA_DIR       where stem.db and the generated app key live (default ./data)
    STEM_PUBLIC_URL     URL the sensors and the phone use to reach this relay, e.g. https://stem.example.com
    STEM_APP_KEY        app API key (default: generated once, saved in DATA_DIR/app_key)
    STEM_SHARED_TOKEN   optional device token accepted for any sensor (bulk USB-console provisioning)
    STEM_STALE_MIN      minutes without a report before "sensor offline" (default 390 = 3 x 2 h + 30 min)
    STEM_RETENTION_DAYS readings older than this are deleted (default 400)
    APNS_KEY_PATH, APNS_KEY_ID, APNS_TEAM_ID, APNS_TOPIC (bundle id), APNS_SANDBOX=1 for dev builds
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

import lan_tls
from push import Push

log = logging.getLogger("stem-relay")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

DATA_DIR = Path(os.environ.get("STEM_DATA_DIR", "./data"))
STALE_MIN = int(os.environ.get("STEM_STALE_MIN", "390"))
RETENTION_DAYS = int(os.environ.get("STEM_RETENTION_DAYS", "400"))
SHARED_TOKEN = os.environ.get("STEM_SHARED_TOKEN", "")
PUBLIC_URL = os.environ.get("STEM_PUBLIC_URL", "http://localhost:8080").rstrip("/")
DEDUPE_S = 90  # history rows closer than this to an existing row are the same measurement

SCHEMA = """
CREATE TABLE IF NOT EXISTS sensors (
    device_id TEXT PRIMARY KEY,
    name TEXT,                -- name set in the sensor's portal
    display_name TEXT,        -- name set in the app (wins over name)
    first_seen REAL, last_seen REAL,
    state TEXT,               -- last full JSON payload
    needs_water INTEGER DEFAULT 0, low_battery INTEGER DEFAULT 0,
    offline_notified INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS readings (
    device_id TEXT, ts REAL, moisture_pct INTEGER, raw_mv INTEGER,
    PRIMARY KEY (device_id, ts)
);
CREATE TABLE IF NOT EXISTS reports (
    device_id TEXT, ts REAL, seq INTEGER, trigger TEXT, battery_v REAL, battery_pct INTEGER,
    rssi INTEGER, moisture_pct INTEGER, charging INTEGER
);
CREATE INDEX IF NOT EXISTS reports_dev_ts ON reports(device_id, ts);
CREATE TABLE IF NOT EXISTS device_tokens (
    token TEXT PRIMARY KEY, created REAL, label TEXT, device_id TEXT
);
CREATE TABLE IF NOT EXISTS push_devices (
    apns_token TEXT PRIMARY KEY, sandbox INTEGER, created REAL
);
"""


class DB:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript(SCHEMA)
        cols = [r[1] for r in self.conn.execute("PRAGMA table_info(reports)")]
        if "payload" not in cols:  # 1.1: keep every report's full JSON for the app's debug screen
            self.conn.execute("ALTER TABLE reports ADD COLUMN payload TEXT")
        self.lock = threading.RLock()

    def q(self, sql: str, args: tuple = ()) -> list[sqlite3.Row]:
        with self.lock:
            return self.conn.execute(sql, args).fetchall()

    def x(self, sql: str, args: tuple = ()) -> int:
        with self.lock:
            return self.conn.execute(sql, args).rowcount

    @contextlib.contextmanager
    def tx(self):
        with self.lock:
            self.conn.execute("BEGIN")
            try:
                yield self.conn
                self.conn.execute("COMMIT")
            except BaseException:
                self.conn.execute("ROLLBACK")
                raise


class Rename(BaseModel):
    display_name: Optional[str] = Field(default=None, max_length=48)


class TokenReq(BaseModel):
    label: Optional[str] = Field(default=None, max_length=48)


class PushReg(BaseModel):
    apns_token: str = Field(pattern=r"^[0-9a-fA-F]{32,200}$")
    sandbox: bool = False


def load_app_key() -> str:
    key = os.environ.get("STEM_APP_KEY")
    if key:
        return key
    f = DATA_DIR / "app_key"
    if f.exists():
        return f.read_text().strip()
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    key = secrets.token_urlsafe(24)
    f.write_text(key)
    f.chmod(0o600)
    return key


def pairing_link(app_key: str) -> str:
    link = f"stem://pair?server={quote(PUBLIC_URL, safe='')}&key={quote(app_key, safe='')}"
    cert = lan_tls.current(DATA_DIR)
    return link + (f"&fp={lan_tls.fingerprint(cert)}" if cert else "")


def check_public_url() -> None:
    """Sensors only connect over TLS and check the certificate and the host name."""
    import ipaddress
    from urllib.parse import urlparse

    u = urlparse(PUBLIC_URL)
    try:
        is_ip = bool(ipaddress.ip_address(u.hostname or ""))
    except ValueError:
        is_ip = False
    if u.scheme == "http":
        log.error("STEM_PUBLIC_URL is plain http: sensors (firmware 1.7.0+) and the app refuse unencrypted connections. "
                  "Use a domain with docker-compose + Caddy, or 'python stem_relay.py' on a home network.")
    elif is_ip and not lan_tls.current(DATA_DIR):
        log.warning("STEM_PUBLIC_URL is https with an IP address, but the relay has no certificate of its own: sensors "
                    "will refuse it. Use a domain name (docker-compose + Caddy) or start with 'python stem_relay.py'.")


def print_pairing(app_key: str) -> None:
    check_public_url()
    link = pairing_link(app_key)
    log.info("App pairing link (open on the iPhone, or scan the QR code in the app): %s", link)
    try:
        import qrcode  # optional

        qr = qrcode.QRCode(border=1)
        qr.add_data(link)
        qr.print_ascii(invert=True)
    except ImportError:
        pass


# ---------------------------------------------------------------------------------------------
# Firmware updates
# ---------------------------------------------------------------------------------------------
def version_tuple(v: Any) -> Optional[tuple[int, ...]]:
    return tuple(map(int, v.split("."))) if isinstance(v, str) and re.fullmatch(r"\d{1,5}(\.\d{1,5}){2}", v) else None


def newest_firmware(folder: Path, board: Any) -> Optional[dict]:
    """The newest signed update for this board, as written by tools/sign_firmware.py."""
    best = None
    for f in folder.glob("*.json"):
        try:
            o = json.loads(f.read_text())
            image = f.with_suffix(".bin")
            if (o["board"] == board and version_tuple(o["version"]) and image.stat().st_size == o["size"]
                    and (best is None or version_tuple(o["version"]) > version_tuple(best["version"]))):
                best = {k: o[k] for k in ("version", "board", "size", "sha256", "sig")} | {"path": image}
        except (OSError, ValueError, KeyError, TypeError):
            log.warning("ignored %s: not a signed update", f.name)
    return best


# ---------------------------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------------------------
def create_app(db_path: Optional[Path] = None, app_key: Optional[str] = None, push: Optional[Push] = None,
               background: bool = True) -> FastAPI:
    db = DB(db_path or DATA_DIR / "stem.db")
    key = app_key or load_app_key()
    push = push or Push.from_env()
    app = FastAPI(title="Stem relay", version="1.2.0")
    app.state.db = db
    app.state.push = push
    firmware_dir = (db_path.parent if db_path else DATA_DIR) / "firmware"

    def require_app(authorization: str = Header(default="")) -> None:
        if not secrets.compare_digest(authorization, f"Bearer {key}"):
            raise HTTPException(401, "bad app key")

    def notify(title: str, body: str, device_id: str, kind: str) -> None:
        tokens = [(r["apns_token"], bool(r["sandbox"])) for r in db.q("SELECT * FROM push_devices")]
        if not tokens:
            log.info("push (no phones registered): %s - %s", title, body)
            return
        dead = push.send_all(tokens, title, body, {"device_id": device_id, "kind": kind})
        for t in dead:
            db.x("DELETE FROM push_devices WHERE apns_token=?", (t,))

    def label(row: sqlite3.Row | dict) -> str:
        return row["display_name"] or row["name"] or f"Stem {row['device_id'][-6:].upper()}"

    def check_sensor(token: str, dev: Optional[str]) -> None:
        """Refuse unknown tokens. With a device id: also bind a new token to it, refuse another sensor's token."""
        if SHARED_TOKEN and token and secrets.compare_digest(token, SHARED_TOKEN):
            return
        rows = db.q("SELECT * FROM device_tokens WHERE token=?", (token,)) if token else []
        if not rows:
            raise HTTPException(401, "unknown device token")
        bound = rows[0]["device_id"]
        if dev and bound and bound != dev:
            raise HTTPException(403, "token belongs to another sensor")
        if dev and not bound:
            db.x("UPDATE device_tokens SET device_id=? WHERE token=?", (dev, token))

    # ---------------- sensors ------------------------------------------------------------------
    @app.post("/api/stem")
    async def ingest(request: Request, x_device_token: str = Header(default=""),
                     authorization: str = Header(default="")):
        token = x_device_token or authorization.removeprefix("Bearer ").strip()
        try:
            p = await request.json()
        except Exception:
            raise HTTPException(400, "invalid JSON")
        if not isinstance(p, dict) or not isinstance(p.get("device_id"), str) or not p["device_id"]:
            raise HTTPException(400, "device_id missing")
        dev = p["device_id"].lower()[:32]

        check_sensor(token, dev)

        now = time.time()
        events = store_report(db, dev, p, now)
        row = db.q("SELECT * FROM sensors WHERE device_id=?", (dev,))[0]
        for kind in events:
            if kind == "needs_water":
                notify(f"{label(row)} needs water", f"Soil moisture is {p.get('moisture_pct')} %.", dev, kind)
            elif kind == "low_battery":
                notify(f"{label(row)}: battery low", "Charge it over USB-C within a few days.", dev, kind)
            elif kind == "back_online":
                pass  # silent: the app shows it
        reply: dict[str, Any] = {"ok": True}
        fw, new = version_tuple(p.get("fw")), newest_firmware(firmware_dir, p.get("board")) if p.get("board") else None
        if fw and new and version_tuple(new["version"]) > fw:
            reply["update"] = {k: v for k, v in new.items() if k != "path"}
        return reply

    @app.get("/api/stem/firmware/{board}/{version}")
    def firmware(board: str, version: str, x_device_token: str = Header(default="")):
        check_sensor(x_device_token, None)
        new = newest_firmware(firmware_dir, board)
        if not new or new["version"] != version:
            raise HTTPException(404, "no such firmware")
        return FileResponse(new["path"], media_type="application/octet-stream")

    # ---------------- app API --------------------------------------------------------------------
    @app.get("/api/v1/sensors", dependencies=[Depends(require_app)])
    def list_sensors():
        rows = db.q("SELECT * FROM sensors ORDER BY COALESCE(display_name, name, device_id)")
        return {"sensors": [sensor_json(r) for r in rows], "server_time": time.time(), "stale_after_min": STALE_MIN}

    @app.get("/api/v1/sensors/{device_id}", dependencies=[Depends(require_app)])
    def get_sensor(device_id: str):
        rows = db.q("SELECT * FROM sensors WHERE device_id=?", (device_id,))
        if not rows:
            raise HTTPException(404, "unknown sensor")
        return sensor_json(rows[0])

    @app.get("/api/v1/sensors/{device_id}/history", dependencies=[Depends(require_app)])
    def history(device_id: str, hours: float = 168):
        since = time.time() - min(max(hours, 1), 24 * 400) * 3600
        readings = db.q("SELECT ts, moisture_pct, raw_mv FROM readings WHERE device_id=? AND ts>=? ORDER BY ts",
                        (device_id, since))
        reports = db.q("SELECT ts, trigger, battery_v, battery_pct, rssi, charging FROM reports "
                       "WHERE device_id=? AND ts>=? ORDER BY ts", (device_id, since))
        return {
            "readings": [{"t": r["ts"], "moisture_pct": r["moisture_pct"], "raw_mv": r["raw_mv"]} for r in readings],
            "reports": [{"t": r["ts"], "trigger": r["trigger"], "battery_v": r["battery_v"],
                         "battery_pct": r["battery_pct"], "rssi": r["rssi"], "charging": bool(r["charging"])}
                        for r in reports],
        }

    @app.get("/api/v1/sensors/{device_id}/debug", dependencies=[Depends(require_app)])
    def debug(device_id: str, limit: int = 50):
        """For the app's debug screen: the last full report and the latest report log, each with its JSON."""
        rows = db.q("SELECT * FROM sensors WHERE device_id=?", (device_id,))
        if not rows:
            raise HTTPException(404, "unknown sensor")
        reps = db.q("SELECT ts, payload FROM reports WHERE device_id=? ORDER BY ts DESC LIMIT ?",
                    (device_id, max(1, min(limit, 500))))
        return {
            "device_id": device_id,
            "first_seen": rows[0]["first_seen"],
            "last_seen": rows[0]["last_seen"],
            "last_payload": json.loads(rows[0]["state"] or "{}"),
            "reports": [{"t": r["ts"], "payload": json.loads(r["payload"]) if r["payload"] else {}} for r in reps],
        }

    @app.patch("/api/v1/sensors/{device_id}", dependencies=[Depends(require_app)])
    def rename(device_id: str, body: Rename):
        name = (body.display_name or "").strip() or None
        if not db.x("UPDATE sensors SET display_name=? WHERE device_id=?", (name, device_id)):
            raise HTTPException(404, "unknown sensor")
        return get_sensor(device_id)

    @app.delete("/api/v1/sensors/{device_id}", dependencies=[Depends(require_app)])
    def delete_sensor(device_id: str):
        with db.tx() as c:
            for t in ("sensors", "readings", "reports", "device_tokens"):
                c.execute(f"DELETE FROM {t} WHERE device_id=?", (device_id,))
        return {"ok": True}

    @app.post("/api/v1/device-tokens", dependencies=[Depends(require_app)])
    def new_device_token(body: TokenReq):
        """Called by the app right before it provisions a sensor. The token is bound to the first
        sensor that reports with it."""
        tok = secrets.token_urlsafe(18)
        db.x("INSERT INTO device_tokens(token, created, label) VALUES (?,?,?)", (tok, time.time(), body.label))
        # cert_pem: our own certificate, which the sensor must be told to trust. null = public certificate.
        return {"token": tok, "ingest_url": f"{PUBLIC_URL}/api/stem", "cert_pem": lan_tls.current(DATA_DIR)}

    @app.get("/api/v1/device-tokens/{token}", dependencies=[Depends(require_app)])
    def token_status(token: str):
        """The app polls this after provisioning to see the sensor's first report arrive."""
        rows = db.q("SELECT device_id FROM device_tokens WHERE token=?", (token,))
        if not rows:
            raise HTTPException(404, "unknown token")
        dev = rows[0]["device_id"]
        sensor = None
        if dev:
            s = db.q("SELECT * FROM sensors WHERE device_id=?", (dev,))
            sensor = sensor_json(s[0]) if s else None
        return {"device_id": dev, "sensor": sensor}

    @app.post("/api/v1/push", dependencies=[Depends(require_app)])
    def register_push(body: PushReg):
        db.x("INSERT OR REPLACE INTO push_devices(apns_token, sandbox, created) VALUES (?,?,?)",
             (body.apns_token.lower(), int(body.sandbox), time.time()))
        return {"ok": True, "push_configured": push.configured}

    @app.delete("/api/v1/push/{apns_token}", dependencies=[Depends(require_app)])
    def unregister_push(apns_token: str):
        db.x("DELETE FROM push_devices WHERE apns_token=?", (apns_token.lower(),))
        return {"ok": True}

    @app.get("/api/v1/info", dependencies=[Depends(require_app)])
    def info():
        return {"version": app.version, "public_url": PUBLIC_URL, "ingest_url": f"{PUBLIC_URL}/api/stem",
                "push_configured": push.configured, "stale_after_min": STALE_MIN}

    @app.get("/healthz")
    def healthz():
        return {"ok": True}

    # ---------------- background: offline detection + retention -----------------------------
    def sweep_once(now: Optional[float] = None) -> list[str]:
        now = now or time.time()
        went_offline = []
        for r in db.q("SELECT * FROM sensors WHERE offline_notified=0 AND last_seen < ?", (now - STALE_MIN * 60,)):
            db.x("UPDATE sensors SET offline_notified=1 WHERE device_id=?", (r["device_id"],))
            hours = (now - r["last_seen"]) / 3600
            notify(f"{label(r)} is offline", f"No report for {hours:.0f} h. Battery empty or Wi-Fi out of reach?",
                   r["device_id"], "offline")
            went_offline.append(r["device_id"])
        cutoff = now - RETENTION_DAYS * 86400
        db.x("DELETE FROM readings WHERE ts < ?", (cutoff,))
        db.x("DELETE FROM reports WHERE ts < ?", (cutoff,))
        return went_offline

    app.state.sweep_once = sweep_once

    if background:
        @app.on_event("startup")
        async def _start():
            print_pairing(key)

            async def loop():
                while True:
                    try:
                        await asyncio.to_thread(sweep_once)
                    except Exception:
                        log.exception("sweep failed")
                    await asyncio.sleep(600)

            app.state.sweeper = asyncio.create_task(loop())

    return app


def _int(v: Any) -> Optional[int]:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _float(v: Any) -> Optional[float]:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def store_report(db: DB, dev: str, p: dict, now: float) -> list[str]:
    """Store one report. Returns notification events: needs_water / low_battery (rising edges), back_online."""
    events: list[str] = []
    needs_water = bool(p.get("needs_water")) and p.get("reading_valid", True) is not False
    low_battery = bool(p.get("low_battery"))
    with db.tx() as c:
        old = c.execute("SELECT * FROM sensors WHERE device_id=?", (dev,)).fetchone()
        if old is None:
            c.execute("INSERT INTO sensors(device_id, first_seen) VALUES (?,?)", (dev, now))
        else:
            if needs_water and not old["needs_water"]:
                events.append("needs_water")
            if low_battery and not old["low_battery"]:
                events.append("low_battery")
            if old["offline_notified"]:
                events.append("back_online")
        if old is None and needs_water:
            events.append("needs_water")
        if old is None and low_battery:
            events.append("low_battery")
        name = p.get("name") if isinstance(p.get("name"), str) else None
        c.execute("UPDATE sensors SET name=?, last_seen=?, state=?, needs_water=?, low_battery=?, offline_notified=0 "
                  "WHERE device_id=?", (name, now, json.dumps(p), int(needs_water), int(low_battery), dev))
        c.execute("INSERT INTO reports(device_id, ts, seq, trigger, battery_v, battery_pct, rssi, moisture_pct, "
                  "charging, payload) VALUES (?,?,?,?,?,?,?,?,?,?)",
                  (dev, now, _int(p.get("seq")), str(p.get("trigger", ""))[:16], _float(p.get("battery_v")),
                   _int(p.get("battery_pct")), _int(p.get("rssi")), _int(p.get("moisture_pct")),
                   int(bool(p.get("charging"))), json.dumps(p)[:8000]))

        hist = p.get("history")
        rows: list[tuple[float, int, Optional[int]]] = []
        if isinstance(hist, list) and hist:
            for h in hist:
                if isinstance(h, list) and len(h) >= 2 and _float(h[0]) is not None and _int(h[1]) is not None:
                    rows.append((now - float(h[0]), int(h[1]), _int(h[2]) if len(h) > 2 else None))
        elif _int(p.get("moisture_pct")) is not None and p.get("reading_valid", True) is not False:
            rows.append((now, int(p["moisture_pct"]), _int(p.get("raw_mv"))))
        for ts, pct, mv in rows:
            dup = c.execute("SELECT 1 FROM readings WHERE device_id=? AND ts BETWEEN ? AND ? LIMIT 1",
                            (dev, ts - DEDUPE_S, ts + DEDUPE_S)).fetchone()
            if not dup:
                c.execute("INSERT OR IGNORE INTO readings VALUES (?,?,?,?)", (dev, round(ts, 1), pct, mv))
    return events


def sensor_json(r: sqlite3.Row) -> dict:
    s = json.loads(r["state"] or "{}")
    age_min = (time.time() - r["last_seen"]) / 60 if r["last_seen"] else None
    return {
        "device_id": r["device_id"],
        "name": r["display_name"] or r["name"] or f"Stem {r['device_id'][-6:].upper()}",
        "device_name": r["name"],
        "first_seen": r["first_seen"],
        "last_seen": r["last_seen"],
        "online": age_min is not None and age_min < STALE_MIN,
        "moisture_pct": s.get("moisture_pct"),
        "reading_valid": s.get("reading_valid", True),
        "needs_water": bool(r["needs_water"]),
        "dry_threshold_pct": s.get("dry_threshold_pct"),
        "calibrated": s.get("calibrated"),
        "battery_v": _float(s.get("battery_v")),
        "battery_pct": s.get("battery_pct"),
        "low_battery": bool(r["low_battery"]),
        "charging": bool(s.get("charging")),
        "usb_power": bool(s.get("usb_power")),
        "rssi": s.get("rssi"),
        "fw": s.get("fw"),
        "trigger": s.get("trigger"),
        "last_error": s.get("last_error"),
        # automatic calibration (firmware 1.6.0+; absent on older firmware)
        "cal_mode": s.get("cal_mode"),
        "cal_learned": s.get("cal_learned"),
        "cal_dry_mv": s.get("cal_dry_mv"),
        "cal_wet_mv": s.get("cal_wet_mv"),
        "in_soil": s.get("in_soil"),
        "raw_mv": s.get("raw_mv"),
    }


app = create_app() if __name__ != "__main__" and os.environ.get("STEM_NO_AUTOAPP") != "1" else None

if __name__ == "__main__":  # home network without a domain name: HTTPS with our own certificate
    import uvicorn

    cert_file, key_file = lan_tls.ensure(DATA_DIR, PUBLIC_URL)
    os.environ["STEM_LAN_TLS"] = "1"
    uvicorn.run(create_app(), host="0.0.0.0", port=lan_tls.port(PUBLIC_URL), ssl_certfile=str(cert_file),
                ssl_keyfile=str(key_file))
