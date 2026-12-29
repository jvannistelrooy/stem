import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking  // Linux (CI checks only)
#endif

/// Everything the app needs from "a place where sensor reports end up".
/// Implemented by the real relay client and by the demo backend.
protocol SensorBackend: Sendable {
    func info() async throws -> RelayInfo
    func sensors() async throws -> SensorList
    func history(deviceId: String, hours: Double) async throws -> SensorHistory
    func rename(deviceId: String, to name: String?) async throws -> Sensor
    func delete(deviceId: String) async throws
    func newDeviceToken(label: String?) async throws -> DeviceToken
    func tokenStatus(_ token: String) async throws -> TokenStatus
    func registerPush(apnsToken: String, sandbox: Bool) async throws
    func debug(deviceId: String) async throws -> SensorDebug
}

enum RelayError: LocalizedError {
    case badKey, notFound, http(Int, String), transport(String)

    var errorDescription: String? {
        switch self {
        case .badKey: return "The server refused the app key. Pair the app again."
        case .notFound: return "Not found on the server."
        case let .http(code, msg): return "Server error \(code): \(msg)"
        case let .transport(msg): return msg
        }
    }
}

struct RelayClient: SensorBackend {
    let config: RelayConfig
    let session: URLSession

    init(config: RelayConfig) {
        self.config = config
        session = PinnedSession.session(fingerprint: config.fingerprint)
    }

    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase
        return d
    }()

    private func request<T: Decodable>(_ method: String, _ path: String, query: [URLQueryItem] = [],
                                       body: [String: Any?]? = nil, as: T.Type,
                                       decoder: JSONDecoder = RelayClient.decoder) async throws -> T {
        var comps = URLComponents(url: config.server.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { comps.queryItems = query }
        var req = URLRequest(url: comps.url!, timeoutInterval: 15)
        req.httpMethod = method
        req.setValue("Bearer \(config.key)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body.mapValues { $0 ?? NSNull() })
        }
        let data: Data
        let resp: URLResponse
        do {
            (data, resp) = try await session.data(for: req)
        } catch {
            throw RelayError.transport("Can't reach \(config.server.host ?? "the server"): \(error.localizedDescription)")
        }
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        switch code {
        case 200..<300: break
        case 401: throw RelayError.badKey
        case 404: throw RelayError.notFound
        default: throw RelayError.http(code, String(data: data, encoding: .utf8) ?? "")
        }
        return try decoder.decode(T.self, from: data)
    }

    private struct OK: Decodable {}

    func info() async throws -> RelayInfo { try await request("GET", "api/v1/info", as: RelayInfo.self) }

    func sensors() async throws -> SensorList { try await request("GET", "api/v1/sensors", as: SensorList.self) }

    func history(deviceId: String, hours: Double) async throws -> SensorHistory {
        try await request("GET", "api/v1/sensors/\(deviceId)/history",
                          query: [URLQueryItem(name: "hours", value: String(Int(hours)))], as: SensorHistory.self)
    }

    func rename(deviceId: String, to name: String?) async throws -> Sensor {
        try await request("PATCH", "api/v1/sensors/\(deviceId)", body: ["display_name": name], as: Sensor.self)
    }

    func delete(deviceId: String) async throws {
        _ = try await request("DELETE", "api/v1/sensors/\(deviceId)", as: OK.self)
    }

    func newDeviceToken(label: String?) async throws -> DeviceToken {
        try await request("POST", "api/v1/device-tokens", body: ["label": label], as: DeviceToken.self)
    }

    func tokenStatus(_ token: String) async throws -> TokenStatus {
        try await request("GET", "api/v1/device-tokens/\(token)", as: TokenStatus.self)
    }

    func registerPush(apnsToken: String, sandbox: Bool) async throws {
        _ = try await request("POST", "api/v1/push", body: ["apns_token": apnsToken, "sandbox": sandbox], as: OK.self)
    }

    func debug(deviceId: String) async throws -> SensorDebug {
        try await request("GET", "api/v1/sensors/\(deviceId)/debug", query: [URLQueryItem(name: "limit", value: "100")],
                          as: SensorDebug.self, decoder: SensorDebug.decoder)
    }
}
