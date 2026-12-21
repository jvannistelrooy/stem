import Foundation

/// One Stem sensor as the relay reports it (latest state). JSON is snake_case.
struct Sensor: Codable, Identifiable, Hashable, Sendable {
    var deviceId: String
    var name: String
    var deviceName: String?
    var firstSeen: Double?
    var lastSeen: Double?
    var online: Bool
    var moisturePct: Int?
    var readingValid: Bool?
    var needsWater: Bool
    var dryThresholdPct: Int?
    var calibrated: Bool?
    var batteryV: Double?
    var batteryPct: Int?
    var lowBattery: Bool
    var charging: Bool
    var usbPower: Bool
    var rssi: Int?
    var fw: String?
    var trigger: String?
    var lastError: String?

    var id: String { deviceId }
    var lastSeenDate: Date? { lastSeen.map { Date(timeIntervalSince1970: $0) } }
    var threshold: Int { dryThresholdPct ?? 30 }
    var shortId: String { String(deviceId.suffix(6)).uppercased() }

    enum Status: Equatable { case ok, needsWater, wet, offline, invalid, unknown }

    var status: Status {
        if !online { return .offline }
        if readingValid == false { return .invalid }
        guard let m = moisturePct else { return .unknown }
        if needsWater || m < threshold { return .needsWater }
        if m >= 90 { return .wet }
        return .ok
    }

    var statusText: String {
        switch status {
        case .ok: return "Happy"
        case .needsWater: return "Needs water"
        case .wet: return "Very wet"
        case .offline: return "Offline"
        case .invalid: return "Check sensor"
        case .unknown: return "Waiting for data"
        }
    }

    /// Wi-Fi signal in 0...3 bars (firmware README: >= -67 good, -67..-75 usable, < -75 weak).
    var signalBars: Int {
        guard let r = rssi, r != 0 else { return 0 }
        if r >= -67 { return 3 }
        if r >= -75 { return 2 }
        return 1
    }
}

struct SensorList: Codable, Sendable {
    var sensors: [Sensor]
    var serverTime: Double?
    var staleAfterMin: Int?
}

struct Reading: Codable, Identifiable, Hashable, Sendable {
    var t: Double
    var moisturePct: Int
    var rawMv: Int?
    var id: Double { t }
    var date: Date { Date(timeIntervalSince1970: t) }
}

struct ReportPoint: Codable, Identifiable, Hashable, Sendable {
    var t: Double
    var trigger: String?
    var batteryV: Double?
    var batteryPct: Int?
    var rssi: Int?
    var charging: Bool?
    var id: Double { t }
    var date: Date { Date(timeIntervalSince1970: t) }
}

struct SensorHistory: Codable, Sendable {
    var readings: [Reading]
    var reports: [ReportPoint]

    /// Moisture points where watering happened (a rise of 10+ points between two readings).
    var waterings: [Reading] {
        guard readings.count > 1 else { return [] }
        return zip(readings, readings.dropFirst()).compactMap { a, b in b.moisturePct - a.moisturePct >= 10 ? b : nil }
    }
}

struct DeviceToken: Codable, Sendable {
    var token: String
    var ingestUrl: String
}

struct TokenStatus: Codable, Sendable {
    var deviceId: String?
    var sensor: Sensor?
}

struct RelayInfo: Codable, Sendable {
    var version: String
    var publicUrl: String
    var ingestUrl: String
    var pushConfigured: Bool
    var staleAfterMin: Int
}

/// Server URL + app key, from the relay's pairing link: stem://pair?server=<url>&key=<key>
struct RelayConfig: Equatable, Sendable {
    var server: URL
    var key: String

    init(server: URL, key: String) {
        self.server = server
        self.key = key
    }

    init?(pairingURL url: URL) {
        guard url.scheme == "stem", url.host == "pair",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let s = items.first(where: { $0.name == "server" })?.value,
              let k = items.first(where: { $0.name == "key" })?.value, !k.isEmpty,
              let server = RelayConfig.normalize(s)
        else { return nil }
        self.init(server: server, key: k)
    }

    /// "stem.example.com" -> https://stem.example.com ; strips trailing slashes.
    static func normalize(_ raw: String) -> URL? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("/") { s.removeLast() }
        if s.isEmpty { return nil }
        if !s.lowercased().hasPrefix("http://") && !s.lowercased().hasPrefix("https://") { s = "https://" + s }
        guard let u = URL(string: s), u.host != nil else { return nil }
        return u
    }
}

/// Plant presets for the "needs water below" threshold (firmware README section 3).
enum PlantType: String, CaseIterable, Identifiable, Sendable {
    case succulent, typical, thirsty
    var id: String { rawValue }
    var title: String {
        switch self {
        case .succulent: return "Succulent / cactus"
        case .typical: return "Most houseplants"
        case .thirsty: return "Fern / thirsty plant"
        }
    }
    var threshold: Int {
        switch self {
        case .succulent: return 12
        case .typical: return 30
        case .thirsty: return 40
        }
    }
}

extension String {
    /// Longest prefix that fits in `maxBytes` of UTF-8 without splitting a character (emoji, é, …).
    func utf8Prefix(maxBytes: Int) -> String {
        if utf8.count <= maxBytes { return self }
        var out = ""
        var used = 0
        for ch in self {
            let n = String(ch).utf8.count
            if used + n > maxBytes { break }
            out.append(ch)
            used += n
        }
        return out
    }
}
