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
    // Automatic calibration and raw values (firmware 1.6.0+, relay 1.1+; nil on older versions)
    var calMode: String? = nil
    var calLearned: Bool? = nil
    var calDryMv: Int? = nil
    var calWetMv: Int? = nil
    var inSoil: Bool? = nil
    var rawMv: Int? = nil

    var id: String { deviceId }
    var lastSeenDate: Date? { lastSeen.map { Date(timeIntervalSince1970: $0) } }
    var threshold: Int { dryThresholdPct ?? 30 }
    var shortId: String { String(deviceId.suffix(6)).uppercased() }

    enum Status: Equatable { case ok, needsWater, wet, offline, invalid, notInSoil, unknown }

    var status: Status {
        if !online { return .offline }
        if readingValid == false { return .invalid }
        if inSoil == false { return .notInSoil }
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
        case .notInSoil: return "Not in soil"
        case .unknown: return "Waiting for data"
        }
    }

    /// Self-calibration state, for the plant page.
    enum Calibration: Equatable { case learning, automatic, manual, notCalibrated }

    var calibration: Calibration {
        switch calMode {
        case "manual": return .manual
        case "auto": return calLearned == true ? .automatic : .learning
        default: return calibrated == true ? .manual : .notCalibrated  // firmware before 1.6.0
        }
    }

    /// True while percentages are still based on the factory estimate (no watering learned yet).
    var isLearning: Bool { calibration == .learning }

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

/// Relay /api/v1/sensors/{id}/debug: the sensor's own JSON, unmodified, per report.
struct SensorDebug: Decodable, Sendable {
    struct Report: Decodable, Identifiable, Sendable {
        var t: Double
        var payload: [String: JSONValue]
        var id: Double { t }
        var date: Date { Date(timeIntervalSince1970: t) }
    }
    var deviceId: String
    var firstSeen: Double?
    var lastSeen: Double?
    var lastPayload: [String: JSONValue]
    var reports: [Report]

    // Decoded with a plain JSONDecoder: the payload keys must stay exactly as the sensor sent them.
    enum CodingKeys: String, CodingKey {
        case deviceId = "device_id", firstSeen = "first_seen", lastSeen = "last_seen", lastPayload = "last_payload", reports
    }

    static let decoder = JSONDecoder()
}

/// Any JSON value, kept as sent (the debug screen shows every field, also ones this app version doesn't know).
enum JSONValue: Codable, Hashable, Sendable, CustomStringConvertible {
    case string(String), number(Double), bool(Bool), array([JSONValue]), object([String: JSONValue]), null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case let .string(s): try c.encode(s)
        case let .number(n): try c.encode(n)
        case let .bool(b): try c.encode(b)
        case let .array(a): try c.encode(a)
        case let .object(o): try c.encode(o)
        case .null: try c.encodeNil()
        }
    }

    var description: String {
        switch self {
        case let .string(s): return s
        case let .number(n):
            if n == n.rounded() && abs(n) < 1e15 { return String(Int64(n)) }
            // Up to 3 decimals, trailing zeros dropped: 3.9080000000000004 -> 3.908
            var s = String(format: "%.3f", n)
            while s.hasSuffix("0") { s.removeLast() }
            if s.hasSuffix(".") { s.removeLast() }
            return s
        case let .bool(b): return b ? "true" : "false"
        case let .array(a): return "[" + a.map(\.description).joined(separator: ", ") + "]"
        case let .object(o): return "{" + o.keys.sorted().map { "\($0): \(o[$0]!)" }.joined(separator: ", ") + "}"
        case .null: return "null"
        }
    }

    var number: Double? { if case let .number(n) = self { return n } else { return nil } }
}

/// Pretty JSON text of a payload (sorted keys), for copy/share.
func prettyJSON(_ dict: [String: JSONValue]) -> String {
    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted, .sortedKeys]
    return (try? enc.encode(dict)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
}

struct DeviceToken: Codable, Sendable {
    var token: String
    var ingestUrl: String
    /// The relay's own certificate when it runs at home without a domain; the sensor must be told to trust it.
    var certPem: String? = nil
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

/// Server URL + app key, from the relay's pairing link: stem://pair?server=<url>&key=<key>[&fp=<sha256>]
struct RelayConfig: Equatable, Sendable {
    var server: URL
    var key: String
    /// SHA-256 of the relay's own certificate (hex). nil = the server has a public certificate.
    var fingerprint: String?

    init(server: URL, key: String, fingerprint: String? = nil) {
        self.server = server
        self.key = key
        self.fingerprint = fingerprint
    }

    init?(pairingURL url: URL) {
        guard url.scheme == "stem", url.host == "pair",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let s = items.first(where: { $0.name == "server" })?.value,
              let k = items.first(where: { $0.name == "key" })?.value, !k.isEmpty,
              let server = RelayConfig.normalize(s)
        else { return nil }
        let fp = items.first(where: { $0.name == "fp" })?.value?.lowercased()
        if let fp, fp.range(of: "^[0-9a-f]{64}$", options: .regularExpression) == nil { return nil }
        self.init(server: server, key: k, fingerprint: fp)
    }

    /// "stem.example.com" -> https://stem.example.com ; strips trailing slashes. nil for http://: always encrypted.
    static func normalize(_ raw: String) -> URL? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("/") { s.removeLast() }
        if s.isEmpty { return nil }
        if s.lowercased().hasPrefix("http://") { return nil }
        if !s.lowercased().hasPrefix("https://") { s = "https://" + s }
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

/// "27%" in the user's locale (iOS formats the percent sign and spacing per language).
func percentText(_ value: Int?) -> String {
    guard let value else { return "–" }
    return (Double(value) / 100).formatted(.percent.precision(.fractionLength(0)))
}
