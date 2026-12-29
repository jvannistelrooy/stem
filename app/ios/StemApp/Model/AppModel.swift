import Foundation
import Observation
import SwiftUI

@MainActor
@Observable
final class AppModel {
    enum Mode: Equatable { case unpaired, relay(RelayConfig), demo }

    private(set) var mode: Mode = .unpaired
    private(set) var sensors: [Sensor] = []
    private(set) var lastRefresh: Date?
    private(set) var pushConfigured = false
    var isLoading = false
    var error: String?
    var path: [String] = []  // navigation: device ids
    /// Shows the Debug screens (Settings > Developer). On by default while prototyping.
    var developerMode: Bool = UserDefaults.standard.object(forKey: "developerMode") as? Bool ?? true {
        didSet { UserDefaults.standard.set(developerMode, forKey: "developerMode") }
    }

    private var pushToken: String?
    private let defaults = UserDefaults.standard

    var backend: SensorBackend? {
        switch mode {
        case .unpaired: return nil
        case let .relay(c): return RelayClient(config: c)
        case .demo: return DemoBackend()
        }
    }

    var isDemo: Bool { mode == .demo }
    var serverHost: String? { if case let .relay(c) = mode { return c.server.host } else { return nil } }

    /// Screenshot automation (CI): launch with `-StemDemo YES -StemScreen list|detail|add|calibrate|settings`.
    static var screenshotScreen: String? { UserDefaults.standard.string(forKey: "StemScreen") }
    /// `-StemScreen tour`: the app walks through every screen by itself (for screen recordings).
    static var isTour: Bool { screenshotScreen == "tour" }

    /// Sleep helper for the tour.
    static func pause(_ seconds: Double) async { try? await Task.sleep(for: .milliseconds(Int(seconds * 1000))) }

    init() {
        if defaults.bool(forKey: "StemDemo") {
            mode = .demo
        } else if defaults.bool(forKey: "demo") {
            mode = .demo
        } else if let s = defaults.string(forKey: "server"), let url = URL(string: s), let key = Keychain.get("appKey") {
            if url.scheme == "https" {
                mode = .relay(RelayConfig(server: url, key: key, fingerprint: defaults.string(forKey: "serverFingerprint")))
            }  // an old http:// pairing isn't used any more: pair again
        }
        loadCache()
        AppDelegate.onPushToken = { [weak self] token in
            Task { @MainActor in await self?.registerPush(token) }
        }
        AppDelegate.onOpenSensor = { [weak self] id in
            Task { @MainActor in self?.path = [id] }
        }
    }

    // MARK: pairing

    func pair(_ config: RelayConfig) async throws {
        _ = try await RelayClient(config: config).info()  // validates URL + key
        defaults.set(config.server.absoluteString, forKey: "server")
        defaults.set(config.fingerprint, forKey: "serverFingerprint")
        defaults.set(false, forKey: "demo")
        Keychain.set(config.key, for: "appKey")
        mode = .relay(config)
        sensors = []
        await refresh()
        if let pushToken { await registerPush(pushToken) }
    }

    func startDemo() {
        defaults.set(true, forKey: "demo")
        mode = .demo
        Task { await refresh() }
    }

    func signOut() {
        defaults.removeObject(forKey: "server")
        defaults.removeObject(forKey: "serverFingerprint")
        defaults.set(false, forKey: "demo")
        Keychain.set(nil, for: "appKey")
        mode = .unpaired
        sensors = []
        path = []
        saveCache()
    }

    /// stem://pair?server=...&key=...  (opened from the QR code the relay prints)
    func handle(url: URL) {
        guard let c = RelayConfig(pairingURL: url) else { return }
        Task {
            do { try await pair(c) } catch { self.error = error.localizedDescription }
        }
    }

    // MARK: data

    func refresh() async {
        guard let backend else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let list = try await backend.sensors()
            sensors = list.sensors.sorted(by: Self.order)
            lastRefresh = .now
            error = nil
            saveCache()
            if case .relay = mode, let info = try? await backend.info() { pushConfigured = info.pushConfigured }
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Plants that need attention first, then by name.
    static func order(_ a: Sensor, _ b: Sensor) -> Bool {
        func rank(_ s: Sensor) -> Int {
            switch s.status {
            case .needsWater: return 0
            case .offline, .invalid: return 1
            default: return s.lowBattery ? 1 : 2
            }
        }
        return (rank(a), a.name.localizedLowercase) < (rank(b), b.name.localizedLowercase)
    }

    func sensor(_ id: String) -> Sensor? { sensors.first { $0.deviceId == id } }

    func rename(_ id: String, to name: String) async {
        guard let backend else { return }
        do {
            let s = try await backend.rename(deviceId: id, to: name.isEmpty ? nil : name)
            if let i = sensors.firstIndex(where: { $0.deviceId == id }) { sensors[i] = s }
            saveCache()
        } catch { self.error = error.localizedDescription }
    }

    func remove(_ id: String) async {
        guard let backend else { return }
        do {
            try await backend.delete(deviceId: id)
            sensors.removeAll { $0.deviceId == id }
            path.removeAll { $0 == id }
            saveCache()
        } catch { self.error = error.localizedDescription }
    }

    func upsert(_ s: Sensor) {
        if let i = sensors.firstIndex(where: { $0.deviceId == s.deviceId }) { sensors[i] = s } else { sensors.append(s) }
        sensors.sort(by: Self.order)
        saveCache()
    }

    // MARK: push

    private func registerPush(_ token: String) async {
        pushToken = token
        guard case .relay = mode, let backend else { return }
        #if DEBUG
        let sandbox = true
        #else
        let sandbox = false
        #endif
        try? await backend.registerPush(apnsToken: token, sandbox: sandbox)
    }

    // MARK: cache (instant start, offline view)

    private var cacheURL: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("sensors.json")
    }

    private func saveCache() {
        try? FileManager.default.createDirectory(at: cacheURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let enc = JSONEncoder()
        enc.keyEncodingStrategy = .convertToSnakeCase
        try? enc.encode(SensorList(sensors: sensors, serverTime: lastRefresh?.timeIntervalSince1970)).write(to: cacheURL)
    }

    private func loadCache() {
        guard mode != .unpaired, let d = try? Data(contentsOf: cacheURL),
              let list = try? RelayClient.decoder.decode(SensorList.self, from: d) else { return }
        sensors = list.sensors
        lastRefresh = list.serverTime.map { Date(timeIntervalSince1970: $0) }
    }
}
