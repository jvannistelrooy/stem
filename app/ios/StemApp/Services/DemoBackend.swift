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
            let m = Int(Self.moisture(base: p.base, t: now, seed: i))
            return Sensor(deviceId: p.id, name: p.name, deviceName: p.name, firstSeen: now - 40 * 86400,
                          lastSeen: now - Double(600 + i * 2400), online: true, moisturePct: m, readingValid: true,
                          needsWater: m < p.thr, dryThresholdPct: p.thr, calibrated: true,
                          batteryV: 3.5 + Double(p.batt) / 150, batteryPct: p.batt, lowBattery: p.batt < 25,
                          charging: false, usbPower: false, rssi: -58 - i * 9, fw: "1.5.0", trigger: "interval",
                          lastError: "ok")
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
        let readings = (0...n).map { k -> Reading in
            let t = now - Double(n - k) * step
            return Reading(t: t, moisturePct: Int(Self.moisture(base: p.base, t: t, seed: idx)), rawMv: nil)
        }
        let reports = stride(from: 0, through: n, by: 4).map { k -> ReportPoint in
            let t = now - Double(n - k) * step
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

    func delete(deviceId: String) async throws {}
    func newDeviceToken(label: String?) async throws -> DeviceToken {
        DeviceToken(token: "demo-token", ingestUrl: "https://demo.local/api/stem")
    }
    func tokenStatus(_ token: String) async throws -> TokenStatus { TokenStatus(deviceId: nil, sensor: nil) }
    func registerPush(apnsToken: String, sandbox: Bool) async throws {}
}
