import Foundation

/// Fake sensors so the app can be explored (and reviewed by App Review) without hardware.
struct DemoBackend: SensorBackend {
    static let plants: [(id: String, name: String, base: Double, thr: Int, batt: Int)] = [
        ("d0c0ffee0001", "Monstera, living room", 55, 30, 81),
        ("d0c0ffee0002", "Calathea, bedroom", 27, 40, 64),
        ("d0c0ffee0003", "Echeveria, window sill", 18, 12, 22),
    ]

    func info() async throws -> RelayInfo {
        RelayInfo(version: "demo", publicUrl: "https://demo.local", ingestUrl: "https://demo.local/api/stem",
                  pushConfigured: false, staleAfterMin: 390)
    }

    func sensors() async throws -> SensorList {
        let now = Date().timeIntervalSince1970
        let list = Self.plants.enumerated().map { i, p -> Sensor in
            let learning = i == 2
            let m = learning ? Int(Self.learningMoisture(t: now, now: now)) : Int(Self.moisture(base: p.base, t: now, seed: i))
            return Sensor(deviceId: p.id, name: p.name, deviceName: p.name,
                          firstSeen: learning ? now - 40 * 3600 : now - 40 * 86400,
                          lastSeen: now - Double(600 + i * 2400), online: true, moisturePct: m, readingValid: true,
                          needsWater: m < p.thr, dryThresholdPct: p.thr, calibrated: !learning,
                          batteryV: 3.5 + Double(p.batt) / 150, batteryPct: p.batt, lowBattery: p.batt < 25,
                          charging: false, usbPower: false, rssi: -58 - i * 9, fw: "1.6.0", trigger: "interval",
                          lastError: "ok", calMode: "auto", calLearned: !learning, calDryMv: learning ? 1500 : 1576,
                          calWetMv: learning ? 1000 : 880, inSoil: true, rawMv: learning ? 1500 - 5 * m : Self.rawMv(pct: m))
        }
        return SensorList(sensors: list, serverTime: now, staleAfterMin: 390)
    }

    /// Saw-tooth drying curve with a watering every ~6 days plus a little noise.
    static func moisture(base: Double, t: Double, seed: Int) -> Double {
        let period = 6.0 * 86400
        let phase = (t / period + Double(seed) * 0.37).truncatingRemainder(dividingBy: 1)
        let v = base + 30 - phase * 45 + sin(t / 3000 + Double(seed)) * 1.5
        return min(95, max(3, v))
    }

    func history(deviceId: String, hours: Double) async throws -> SensorHistory {
        let idx = Self.plants.firstIndex { $0.id == deviceId } ?? 0
        let p = Self.plants[idx]
        let now = Date().timeIntervalSince1970
        let step = 1800.0
        let n = Int(hours * 3600 / step)
        let learning = idx == 2  // the plant that is still calibrating: inserted 40 h ago, not watered yet
        let inserted = now - 40 * 3600
        let readings = (0...n).compactMap { k -> Reading? in
            let t = now - Double(n - k) * step
            if learning {
                guard t >= inserted else { return nil }
                let m = Int(Self.learningMoisture(t: t, now: now))
                return Reading(t: t, moisturePct: m, rawMv: 1500 - 5 * m)
            }
            let m = Int(Self.moisture(base: p.base, t: t, seed: idx))
            return Reading(t: t, moisturePct: m, rawMv: Self.rawMv(pct: m))
        }
        let reports = stride(from: 0, through: n, by: 4).compactMap { k -> ReportPoint? in
            let t = now - Double(n - k) * step
            if learning && t < inserted { return nil }
            return ReportPoint(t: t, trigger: "interval", batteryV: 3.9, batteryPct: p.batt + (n - k) / 200,
                               rssi: -60, charging: false)
        }
        return SensorHistory(readings: readings, reports: reports)
    }

    func rename(deviceId: String, to name: String?) async throws -> Sensor {
        var s = try await sensors().sensors.first { $0.deviceId == deviceId }!
        if let name { s.name = name }
        return s
    }

    /// Slow drying since insertion, no watering yet.
    static func learningMoisture(t: Double, now: Double) -> Double {
        52 - (40 - (now - t) / 3600) * 0.2 + sin(t / 3000) * 0.8
    }

    static func rawMv(pct: Int) -> Int { 1576 - (1576 - 880) * pct / 100 }

    func debug(deviceId: String) async throws -> SensorDebug {
        let s = try await sensors().sensors.first { $0.deviceId == deviceId }!
        let now = Date().timeIntervalSince1970
        let idx = Self.plants.firstIndex { $0.id == deviceId } ?? 0
        func payload(_ k: Int) -> [String: JSONValue] {
            let t = now - Double(k) * 7200 - 600
            // Same curve as the plant's card and chart, so the log matches what the app shows.
            let m = k == 0 ? (s.moisturePct ?? 0)
                : idx == 2 ? Int(Self.learningMoisture(t: t, now: now)) : Int(Self.moisture(base: Self.plants[idx].base, t: t, seed: idx))
            let raw = idx == 2 ? 1500 - 5 * m : Self.rawMv(pct: m)
            return [
                "device_id": .string(deviceId), "name": .string(s.name), "fw": .string("1.6.0"),
                "seq": .number(Double(412 - k)), "moisture_pct": .number(Double(m)), "raw_mv": .number(Double(raw)),
                "reading_valid": .bool(true), "needs_water": .bool(m < s.threshold), "dry_threshold_pct": .number(Double(s.threshold)),
                "calibrated": .bool(s.calLearned ?? false), "cal_mode": .string("auto"), "cal_learned": .bool(s.calLearned ?? false),
                "cal_dry_mv": .number(Double(s.calDryMv ?? 1500)), "cal_wet_mv": .number(Double(s.calWetMv ?? 1000)),
                "in_soil": .bool(true), "battery_v": .number(3.91 - Double(k) * 0.002), "battery_pct": .number(Double(s.batteryPct ?? 80)),
                "low_battery": .bool(false), "charging": .bool(false), "usb_power": .bool(false),
                "rssi": .number(Double((s.rssi ?? -60) - k % 4)), "wake": .string("timer"),
                "trigger": .string(k % 5 == 3 ? "delta" : "interval"), "boot_count": .number(Double(2210 - k * 4)),
                "uptime_s": .number(Double(931220 - k * 7200)), "last_error": .string("ok"),
            ]
        }
        let count = idx == 2 ? 20 : 24  // the calibrating plant was inserted 40 h ago
        let reports = (0..<count).map { SensorDebug.Report(t: now - Double($0) * 7200 - 600, payload: payload($0)) }
        return SensorDebug(deviceId: deviceId, firstSeen: now - 40 * 86400, lastSeen: now - 600,
                           lastPayload: payload(0), reports: reports)
    }

    func delete(deviceId: String) async throws {}
    func newDeviceToken(label: String?) async throws -> DeviceToken {
        DeviceToken(token: "demo-token", ingestUrl: "https://demo.local/api/stem")
    }
    func tokenStatus(_ token: String) async throws -> TokenStatus { TokenStatus(deviceId: nil, sensor: nil) }
    func registerPush(apnsToken: String, sandbox: Bool) async throws {}
}
