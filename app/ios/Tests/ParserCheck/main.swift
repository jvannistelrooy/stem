// Linux/macOS command-line check of the pure logic (portal HTML parsing, relay JSON decoding, pairing links).
// Run from ios/:  swiftc -o /tmp/check StemApp/Model/Models.swift StemApp/Services/RelayClient.swift \
//                   StemApp/Services/PinnedSession.swift StemApp/Services/PortalClient.swift StemApp/Services/DemoBackend.swift Tests/ParserCheck/main.swift && /tmp/check
import Foundation

var failures = 0
func check(_ cond: Bool, _ msg: String, line: Int = #line) {
    if !cond { failures += 1; print("FAIL line \(line): \(msg)") }
}

// WiFiManager 2.0.17 HTTP_FORM_PARAM: "<br/><input id='{i}' name='{n}' maxlength='{l}' value='{v}' {c}>\n"
let paramHTML = """
<form method='POST' action='paramsave'><h3>Plant</h3><label for='name'>Plant / sensor name</label><br/><input id='name' name='name' maxlength='32' value='Monstera living room' >
<h3>Report to (HTTPS)</h3><label for='url'>Endpoint URL (https://...)</label><br/><input id='url' name='url' maxlength='160' value='https://x.example/api/stem?a=1&amp;b=2' >
<label for='token'>Device token (set; empty = keep, - = clear)</label><br/><input id='token' name='token' maxlength='64' value='' >
<label for='mq_port'>MQTT port (8883 = TLS)</label><br/><input id='mq_port' name='mq_port' maxlength='5' value='1883' type='number' min='1' max='65535'>
<label for='meas'>Measure every (min)</label><br/><input id='meas' name='meas' maxlength='5' value='30' type='number'>
<label for='ant'>Antenna</label><br/><input id='ant' name='ant' maxlength='3' value='ext' >
</form>
"""
let v = PortalParser.inputValues(paramHTML)
check(v["name"] == "Monstera living room", "name \(v["name"] ?? "nil")")
check(v["url"] == "https://x.example/api/stem?a=1&b=2", "url \(v["url"] ?? "nil")")
check(v["token"] == "", "token")
check(v["mq_port"] == "1883", "port")
check(v["meas"] == "30", "meas")
check(v["ant"] == "ext", "ant")

// HTTP_ITEM: "<div><a href='#p' onclick='c(this)' data-ssid='{V}'>{v}</a>{qi}{qp}</div>"
let wifiHTML = """
<div><a href='#p' onclick='c(this)' data-ssid='Jasper&#39;s Wi-Fi'>Jasper&#39;s&#160;Wi-Fi</a><div role='img' class='q q-4 l'></div></div>
<div><a href='#p' onclick='c(this)' data-ssid='Ziggo-5G'>Ziggo-5G</a></div>
<div><a href='#p' onclick='c(this)' data-ssid='Jasper&#39;s Wi-Fi'>dup</a></div>
<div><a href='#p' onclick='c(this)' data-ssid=''>hidden</a></div>
"""
check(PortalParser.ssids(wifiHTML) == ["Jasper's Wi-Fi", "Ziggo-5G"], "ssids \(PortalParser.ssids(wifiHTML))")

// Stem /cal page (firmware portal.cpp calPage)
let calHTML = """
<div class='wrap'><h1>Calibrate</h1><div class='msg'>&#10004; dry point saved: 1872 mV</div><p class='mut'>Current reading</p><div class='big'>3 %</div><div class='bar'><div style='width:3%'></div></div><p class='mut'>raw 1872 mV (noise 6 mV) &middot; dry 1872 mV &middot; wet 1050* mV</p><p class='mut'>* factory default, not yet calibrated</p>
"""
let cal = PortalParser.calPage(calHTML)
check(cal?.pct == 3 && cal?.rawMv == 1872, "cal values \(String(describing: cal))")
check(cal?.message == "✔ dry point saved: 1872 mV" && cal?.ok == true, "cal msg \(cal?.message ?? "nil")")
check(cal?.calibrated == false, "cal flag")
let calBad = PortalParser.calPage(calHTML.replacingOccurrences(of: "&#10004;", with: "&#9888;"))
check(calBad?.ok == false, "cal warning")

check(PortalParser.formEncode(["s": "Jasper's Wi-Fi", "p": "a&b=c d+é"]) == "p=a%26b%3Dc%20d%2B%C3%A9&s=Jasper%27s%20Wi-Fi",
      "form \(PortalParser.formEncode(["s": "Jasper's Wi-Fi", "p": "a&b=c d+é"]))")

// Relay JSON (shape produced by relay/stem_relay.py sensor_json)
let sensorsJSON = """
{"sensors":[{"device_id":"a1b2c3d4e5f6","name":"Monstera","device_name":"Monstera living room","first_seen":1766220000.5,
"last_seen":1766223600.1,"online":true,"moisture_pct":27,"reading_valid":true,"needs_water":true,"dry_threshold_pct":30,
"calibrated":true,"battery_v":3.91,"battery_pct":79,"low_battery":false,"charging":false,"usb_power":false,"rssi":-63,
"fw":"1.5.0","trigger":"dry","last_error":"ok"},
{"device_id":"ffffffffffff","name":"Stem FFFFFF","device_name":null,"first_seen":1,"last_seen":2,"online":false,
"moisture_pct":null,"reading_valid":true,"needs_water":false,"dry_threshold_pct":null,"calibrated":null,"battery_v":null,
"battery_pct":null,"low_battery":false,"charging":false,"usb_power":false,"rssi":null,"fw":null,"trigger":null,"last_error":null}],
"server_time":1766223700.0,"stale_after_min":390}
"""
do {
    let list = try RelayClient.decoder.decode(SensorList.self, from: Data(sensorsJSON.utf8))
    check(list.sensors.count == 2, "count")
    check(list.sensors[0].status == .needsWater && list.sensors[0].batteryV == 3.91 && list.sensors[0].signalBars == 3, "s0")
    check(list.sensors[1].status == .offline && list.sensors[1].threshold == 30, "s1")
} catch { check(false, "decode sensors: \(error)") }

let histJSON = """
{"readings":[{"t":1,"moisture_pct":20,"raw_mv":1800},{"t":2,"moisture_pct":45,"raw_mv":null},{"t":3,"moisture_pct":44,"raw_mv":1400}],
"reports":[{"t":3,"trigger":"delta","battery_v":3.9,"battery_pct":78,"rssi":-60,"charging":false}]}
"""
do {
    let h = try RelayClient.decoder.decode(SensorHistory.self, from: Data(histJSON.utf8))
    check(h.readings.count == 3 && h.waterings.map(\.t) == [2], "history")
} catch { check(false, "decode history: \(error)") }

do {
    let t = try RelayClient.decoder.decode(DeviceToken.self, from: Data(#"{"token":"abc","ingest_url":"https://x/api/stem"}"#.utf8))
    check(t.ingestUrl == "https://x/api/stem" && t.certPem == nil, "token")
    let t2 = try RelayClient.decoder.decode(DeviceToken.self, from: Data(#"{"token":"abc","ingest_url":"https://x","cert_pem":"-----BEGIN CERTIFICATE-----\nAA+/=\n-----END CERTIFICATE-----\n"}"#.utf8))
    check(PortalParser.formEncode(["url_ca": t2.certPem ?? "-"]) == "url_ca=-----BEGIN%20CERTIFICATE-----%0AAA%2B%2F%3D%0A-----END%20CERTIFICATE-----%0A", "cert form")
    let st = try RelayClient.decoder.decode(TokenStatus.self, from: Data(#"{"device_id":null,"sensor":null}"#.utf8))
    check(st.deviceId == nil, "token status")
} catch { check(false, "decode token: \(error)") }

let pair = RelayConfig(pairingURL: URL(string: "stem://pair?server=https%3A%2F%2Fstem.example.com%2F&key=Yx-S_f")!)
check(pair?.server.absoluteString == "https://stem.example.com" && pair?.key == "Yx-S_f", "pair \(String(describing: pair))")
check(RelayConfig.normalize("stem.example.com//")?.absoluteString == "https://stem.example.com", "normalize")
check(RelayConfig.normalize("http://192.168.1.10:8080") == nil && RelayConfig.normalize("HTTP://stem.example.com") == nil, "no unencrypted server")
check(RelayConfig(pairingURL: URL(string: "stem://pair?server=http%3A%2F%2Fstem.example.com&key=k")!) == nil, "no unencrypted pairing")
let fp = String(repeating: "ab", count: 32)
let lan = RelayConfig(pairingURL: URL(string: "stem://pair?server=https%3A%2F%2F192.168.1.10%3A8443&key=k&fp=\(fp.uppercased())")!)
check(lan?.server.absoluteString == "https://192.168.1.10:8443" && lan?.fingerprint == fp && pair?.fingerprint == nil, "home pairing \(String(describing: lan))")
check(RelayConfig(pairingURL: URL(string: "stem://pair?server=stem.local&key=k&fp=abc")!) == nil, "bad fingerprint")
check(RelayConfig(pairingURL: URL(string: "https://evil/pair?server=x&key=y")!) == nil, "scheme")

// Demo curve stays in range
for i in 0..<500 {
    let m = DemoBackend.moisture(base: 55, t: Double(i) * 3600, seed: 1)
    check(m >= 3 && m <= 95, "demo \(m)")
}

// Plant names: firmware 1.5.3 keeps 64 bytes of UTF-8
check("Monstera".utf8Prefix(maxBytes: 64) == "Monstera", "short name")
let longName = String(repeating: "é", count: 40)  // 80 bytes
check(longName.utf8Prefix(maxBytes: 64).utf8.count == 64 && longName.utf8Prefix(maxBytes: 64).count == 32, "é cut")
let emoji = String(repeating: "a", count: 62) + "🌿🌿"  // 62 + 4 + 4 bytes
check(emoji.utf8Prefix(maxBytes: 64) == String(repeating: "a", count: 62), "emoji not split")
let family = String(repeating: "b", count: 60) + "👨‍👩‍👧"  // ZWJ sequence is one Character of 18 bytes
check(family.utf8Prefix(maxBytes: 64) == String(repeating: "b", count: 60), "grapheme not split")

// Relay 1.1 + firmware 1.6.0 fields, and the debug endpoint (payload keys must stay snake_case)
do {
    let j = #"{"device_id":"a","name":"A","online":true,"needs_water":false,"low_battery":false,"charging":false,"usb_power":false,"cal_mode":"auto","cal_learned":false,"cal_dry_mv":1500,"cal_wet_mv":1000,"in_soil":true,"raw_mv":1234}"#
    let s = try RelayClient.decoder.decode(Sensor.self, from: Data(j.utf8))
    check(s.calibration == .learning && s.isLearning && s.rawMv == 1234 && s.calWetMv == 1000, "cal fields")
    let old = try RelayClient.decoder.decode(Sensor.self, from: Data(#"{"device_id":"a","name":"A","online":true,"needs_water":false,"low_battery":false,"charging":false,"usb_power":false,"calibrated":false}"#.utf8))
    check(old.calibration == .notCalibrated && old.calMode == nil, "old firmware")
    let out = try RelayClient.decoder.decode(Sensor.self, from: Data(#"{"device_id":"a","name":"A","online":true,"needs_water":true,"low_battery":false,"charging":false,"usb_power":false,"in_soil":false,"moisture_pct":0}"#.utf8))
    check(out.status == .notInSoil, "not in soil beats needs water")
    let dj = #"{"device_id":"a","first_seen":1,"last_seen":2,"last_payload":{"battery_v":3.91,"cal_mode":"auto","history":[[0,27,1834]],"x":null},"reports":[{"t":2,"payload":{"seq":42,"wake":"timer"}}]}"#
    let d = try SensorDebug.decoder.decode(SensorDebug.self, from: Data(dj.utf8))
    check(d.lastPayload["battery_v"]?.number == 3.91 && d.lastPayload["cal_mode"]?.description == "auto", "debug keys raw")
    check(d.reports[0].payload["seq"]?.description == "42" && d.lastPayload["x"] == JSONValue.null, "debug values")
    check(prettyJSON(["a": .number(1)]).contains("\"a\" : 1"), "pretty json \(prettyJSON(["a": .number(1)]))")
} catch { check(false, "decode 1.6: \(error)") }
check(JSONValue.number(3.9080000000000004).description == "3.908" && JSONValue.number(3.9).description == "3.9" && JSONValue.number(42).description == "42", "number text")
check(percentText(27).contains("27") && percentText(nil) == "–", "percent text")

print(failures == 0 ? "ALL CHECKS PASSED" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
