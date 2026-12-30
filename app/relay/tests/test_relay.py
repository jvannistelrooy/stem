import os, sys, time
from pathlib import Path

os.environ["STEM_NO_AUTOAPP"] = "1"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest
from fastapi.testclient import TestClient

import stem_relay
from push import Push

KEY = "testkey"
H = {"Authorization": f"Bearer {KEY}"}

# Exactly the example payload from firmware/README.md section 7
PAYLOAD = {
    "device_id": "a1b2c3d4e5f6", "name": "Monstera living room", "fw": "1.0.0", "seq": 42,
    "moisture_pct": 27, "raw_mv": 1834, "reading_valid": True, "needs_water": True, "dry_threshold_pct": 30,
    "calibrated": True, "battery_v": 3.91, "battery_pct": 79, "low_battery": False, "charging": False,
    "usb_power": False, "rssi": -63, "wake": "timer", "trigger": "dry", "boot_count": 517, "uptime_s": 931220,
    "last_error": "ok", "history": [[2700, 33, 1752], [1800, 31, 1779], [900, 29, 1805], [0, 27, 1834]],
}


class FakePush(Push):
    def __init__(self):
        super().__init__()
        self.sent = []

    def send_all(self, tokens, title, body, data):
        self.sent.append((title, data["kind"]))
        return []


@pytest.fixture
def env(tmp_path):
    fp = FakePush()
    app = stem_relay.create_app(tmp_path / "t.db", KEY, fp, background=False)
    c = TestClient(app)
    c.post("/api/v1/push", json={"apns_token": "ab" * 32, "sandbox": True}, headers=H)
    return c, fp, app


def token(c):
    r = c.post("/api/v1/device-tokens", json={"label": "test"}, headers=H)
    assert r.status_code == 200
    return r.json()["token"]


def test_app_key_required(env):
    c, _, _ = env
    assert c.get("/api/v1/sensors").status_code == 401
    assert c.get("/api/v1/sensors", headers={"Authorization": "Bearer nope"}).status_code == 401


def test_ingest_requires_known_token(env):
    c, _, _ = env
    assert c.post("/api/stem", json=PAYLOAD).status_code == 401
    assert c.post("/api/stem", json=PAYLOAD, headers={"X-Device-Token": "x"}).status_code == 401


def test_full_flow(env):
    c, fp, _ = env
    tok = token(c)
    assert c.get(f"/api/v1/device-tokens/{tok}", headers=H).json()["device_id"] is None
    # firmware sends both headers
    r = c.post("/api/stem", json=PAYLOAD, headers={"X-Device-Token": tok, "Authorization": f"Bearer {tok}"})
    assert r.status_code == 200
    st = c.get(f"/api/v1/device-tokens/{tok}", headers=H).json()
    assert st["device_id"] == "a1b2c3d4e5f6" and st["sensor"]["moisture_pct"] == 27
    s = c.get("/api/v1/sensors", headers=H).json()["sensors"]
    assert len(s) == 1 and s[0]["name"] == "Monstera living room" and s[0]["needs_water"] and s[0]["online"]
    h = c.get("/api/v1/sensors/a1b2c3d4e5f6/history", headers=H).json()
    assert [x["moisture_pct"] for x in h["readings"]] == [33, 31, 29, 27]
    assert h["reports"][0]["battery_pct"] == 79
    assert fp.sent == [("Monstera living room needs water", "needs_water")]

    # same history resent (HTTP ok, MQTT failed -> firmware resends) is de-duplicated, no 2nd alert
    c.post("/api/stem", json=PAYLOAD, headers={"X-Device-Token": tok})
    h = c.get("/api/v1/sensors/a1b2c3d4e5f6/history", headers=H).json()
    assert len(h["readings"]) == 4 and len(fp.sent) == 1

    # token bound to this sensor: another device_id is refused
    other = dict(PAYLOAD, device_id="ffffffffffff")
    assert c.post("/api/stem", json=other, headers={"X-Device-Token": tok}).status_code == 403

    # debug endpoint: full JSON of each report, newest first
    d = c.get("/api/v1/sensors/a1b2c3d4e5f6/debug", headers=H).json()
    assert d["last_payload"]["boot_count"] == 517 and len(d["reports"]) == 2 and d["reports"][0]["payload"]["seq"] == 42

    # rename in app wins over portal name
    r = c.patch("/api/v1/sensors/a1b2c3d4e5f6", json={"display_name": "Monstera"}, headers=H)
    assert r.json()["name"] == "Monstera"


def test_watered_then_dry_again_alerts_again(env):
    c, fp, _ = env
    tok = token(c)
    hdr = {"X-Device-Token": tok}
    c.post("/api/stem", json=dict(PAYLOAD, history=[]), headers=hdr)
    c.post("/api/stem", json=dict(PAYLOAD, needs_water=False, moisture_pct=70, history=[]), headers=hdr)
    c.post("/api/stem", json=dict(PAYLOAD, history=[]), headers=hdr)
    assert [k for _, k in fp.sent] == ["needs_water", "needs_water"]


def test_full_day_of_readings_in_one_report(env):
    # 24 h without connection at 15 min per reading: 96 rows arrive at once, and the next report overlaps nothing
    c, _, _ = env
    hdr = {"X-Device-Token": token(c)}
    c.post("/api/stem", json=dict(PAYLOAD, history=[[900 * i, 40, 1700] for i in range(95, -1, -1)]), headers=hdr)
    h = c.get("/api/v1/sensors/a1b2c3d4e5f6/history?hours=48", headers=H).json()
    assert len(h["readings"]) == 96


def test_low_battery_and_offline(env):
    c, fp, app = env
    tok = token(c)
    c.post("/api/stem", json=dict(PAYLOAD, needs_water=False, low_battery=True), headers={"X-Device-Token": tok})
    assert [k for _, k in fp.sent] == ["low_battery"]
    assert app.state.sweep_once(time.time() + 3600) == []
    assert app.state.sweep_once(time.time() + 400 * 60) == ["a1b2c3d4e5f6"]
    assert app.state.sweep_once(time.time() + 800 * 60) == []  # only once
    assert fp.sent[-1][1] == "offline"


def test_invalid_reading_does_not_alert(env):
    c, fp, _ = env
    tok = token(c)
    c.post("/api/stem", json=dict(PAYLOAD, reading_valid=False), headers={"X-Device-Token": tok})
    assert fp.sent == []


def test_minimal_payload_and_delete(env):
    c, _, _ = env
    tok = token(c)
    r = c.post("/api/stem", json={"device_id": "x", "moisture_pct": 40, "raw_mv": 1500, "battery_v": 4.0,
                                  "battery_pct": 90, "rssi": -50, "trigger": "test"}, headers={"X-Device-Token": tok})
    assert r.status_code == 200
    assert len(c.get("/api/v1/sensors/x/history", headers=H).json()["readings"]) == 1
    c.delete("/api/v1/sensors/x", headers=H)
    assert c.get("/api/v1/sensors", headers=H).json()["sensors"] == []


def test_pairing_link():
    assert stem_relay.pairing_link("k y").startswith("stem://pair?server=")


def test_auto_calibration_fields(env):
    c, _, _ = env
    tok = token(c)
    p = dict(PAYLOAD, cal_mode="auto", cal_learned=False, cal_dry_mv=1500, cal_wet_mv=1000, in_soil=True)
    c.post("/api/stem", json=p, headers={"X-Device-Token": tok})
    s = c.get("/api/v1/sensors/a1b2c3d4e5f6", headers=H).json()
    assert s["cal_mode"] == "auto" and s["cal_learned"] is False and s["cal_wet_mv"] == 1000 and s["raw_mv"] == 1834


def test_old_database_gets_payload_column(tmp_path):
    import sqlite3
    db = tmp_path / "old.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE reports (device_id TEXT, ts REAL, seq INTEGER, trigger TEXT, battery_v REAL, "
                "battery_pct INTEGER, rssi INTEGER, moisture_pct INTEGER, charging INTEGER)")
    con.commit(); con.close()
    stem_relay.create_app(db, KEY, FakePush(), background=False)
    cols = [r[1] for r in sqlite3.connect(db).execute("PRAGMA table_info(reports)")]
    assert "payload" in cols


# ---------------- firmware updates and encrypted-only connections (firmware 1.7.0) ----------------
def put_firmware(app_dir, board="xiao_c6", version="1.7.1", image=b"\xe9image"):
    d = app_dir / "firmware"
    d.mkdir(exist_ok=True)
    (d / f"{board}-{version}.bin").write_bytes(image)
    (d / f"{board}-{version}.json").write_text(__import__("json").dumps(
        {"version": version, "board": board, "size": len(image), "sha256": "ab" * 32, "sig": "cd" * 64}))


def test_update_offer_and_download(env, tmp_path):
    c, _, _ = env
    h = {"X-Device-Token": token(c)}
    now = PAYLOAD | {"fw": "1.7.0", "board": "xiao_c6", "update": "none"}
    assert c.post("/api/stem", json=now, headers=h).json() == {"ok": True}
    put_firmware(tmp_path, version="1.7.1")
    put_firmware(tmp_path, version="1.10.0", image=b"\xe9newer image")
    put_firmware(tmp_path, board="custom_c3", version="2.0.0")
    (tmp_path / "firmware" / "junk.json").write_text("{")
    up = c.post("/api/stem", json=now, headers=h).json()["update"]
    assert up == {"version": "1.10.0", "board": "xiao_c6", "size": 12, "sha256": "ab" * 32, "sig": "cd" * 64}
    url = "/api/stem/firmware/xiao_c6/1.10.0"
    assert c.get(url).status_code == 401
    r = c.get(url, headers=h)
    assert r.content == b"\xe9newer image" and r.headers["content-length"] == "12"
    assert c.get("/api/stem/firmware/xiao_c6/1.7.1", headers=h).status_code == 404
    assert c.get("/api/stem/firmware/..%2f..%2ft.db/1.10.0", headers=h).status_code == 404
    for same in ({"fw": "1.10.0"}, {"fw": "1.11.0"}, {"fw": "bad"}, {"board": "other"}):
        assert "update" not in c.post("/api/stem", json=now | same, headers=h).json()
    assert "update" not in c.post("/api/stem", json=PAYLOAD, headers=h).json()  # old firmware sends no board


def test_lan_certificate(tmp_path, monkeypatch):
    import lan_tls
    with pytest.raises(SystemExit):
        lan_tls.ensure(tmp_path, "http://192.168.1.10:8080")
    cert, key = lan_tls.ensure(tmp_path, "https://192.168.1.10:8443")
    assert key.stat().st_mode & 0o77 == 0
    pem = cert.read_text()
    assert lan_tls.ensure(tmp_path, "https://192.168.1.10:8443") and cert.read_text() == pem
    with pytest.raises(SystemExit):
        lan_tls.ensure(tmp_path, "https://192.168.1.11:8443")
    assert lan_tls.current(tmp_path) is None  # behind Caddy: not used
    monkeypatch.setenv("STEM_LAN_TLS", "1")
    monkeypatch.setattr(stem_relay, "DATA_DIR", tmp_path)
    assert stem_relay.pairing_link("k").endswith("&fp=" + lan_tls.fingerprint(pem))
    c = TestClient(stem_relay.create_app(tmp_path / "t.db", KEY, FakePush(), background=False))
    assert c.post("/api/v1/device-tokens", json={}, headers=H).json()["cert_pem"] == pem
