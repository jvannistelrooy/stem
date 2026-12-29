import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking  // Linux (CI checks only)
#endif

/// Talks to the sensor's own setup portal (WiFiManager 2.0.17 + Stem's /cal page, firmware portal.cpp)
/// while the phone is joined to the sensor's "Stem-XXXXXX" hotspot (plain HTTP inside its WPA2-encrypted Wi-Fi). It only uses the routes the
/// browser uses, so the firmware does not change:
///   GET  /param          settings form (current values)
///   POST /paramsave      save settings (all fields must be sent: a missing field is stored empty)
///   GET  /wifi?refresh=1 network list
///   POST /wifisave       s=<ssid>&p=<password>  -> sensor joins Wi-Fi, portal closes, first report is sent
///   GET  /cal?do=dry|wet|m  calibration page with the live reading
struct PortalClient: Sendable {
    var base = URL(string: "http://192.168.4.1")!
    var session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 20
        #if !os(Linux)
        c.waitsForConnectivity = false
        #endif
        c.allowsCellularAccess = false
        return URLSession(configuration: c)
    }()

    /// Field names of the settings form in portal.cpp, with the firmware defaults (config.h).
    static let paramDefaults: [String: String] = [
        "name": "", "url": "", "token": "", "url_ca": "", "upd": "auto", "mq_host": "", "mq_port": "8883", "mq_user": "", "mq_pass": "",
        "mq_ca": "", "mq_pfx": "stem", "meas": "30", "rep": "120", "delta": "5", "dry": "30", "exc": "1000", "ant": "int",
    ]

    enum PortalError: LocalizedError {
        case unreachable(String), unexpected(String)
        var errorDescription: String? {
            switch self {
            case let .unreachable(m): return "Can't talk to the sensor: \(m). Is the phone still on the Stem-… Wi-Fi?"
            case let .unexpected(m): return m
            }
        }
    }

    private func get(_ path: String, query: [URLQueryItem] = []) async throws -> String {
        var c = URLComponents(url: base.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { c.queryItems = query }
        return try await send(URLRequest(url: c.url!))
    }

    private func post(_ path: String, form: [String: String]) async throws -> String {
        var req = URLRequest(url: base.appendingPathComponent(path))
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data(PortalParser.formEncode(form).utf8)
        return try await send(req)
    }

    private func send(_ req: URLRequest) async throws -> String {
        do {
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200..<400).contains(http.statusCode) else {
                throw PortalError.unexpected("The sensor answered with an error.")
            }
            return String(decoding: data, as: UTF8.self)
        } catch let e as PortalError {
            throw e
        } catch {
            throw PortalError.unreachable(error.localizedDescription)
        }
    }

    func currentSettings() async throws -> [String: String] {
        let html = try await get("param")
        let found = PortalParser.inputValues(html)
        guard found["url"] != nil else { throw PortalError.unexpected("This doesn't look like a Stem sensor's setup page.") }
        return found
    }

    /// Reads the current settings, applies `changes`, saves everything.
    func updateSettings(_ changes: [String: String]) async throws {
        var form = Self.paramDefaults
        // Keep every field the page shows, also ones newer firmware adds (a field left out is stored empty).
        for (k, v) in try await currentSettings() { form[k] = v }
        form["mq_pass"] = ""  // never shown by the portal; empty = keep the stored password
        for (k, v) in changes { form[k] = v }
        _ = try await post("paramsave", form: form)
    }

    func scanNetworks() async throws -> [String] {
        PortalParser.ssids(try await get("wifi", query: [URLQueryItem(name: "refresh", value: "1")]))
    }

    enum CalAction: String, Sendable { case dry, wet, measure = "m", auto }

    func calibrate(_ action: CalAction) async throws -> PortalParser.CalPage {
        let html = try await get("cal", query: [URLQueryItem(name: "do", value: action.rawValue)])
        guard let page = PortalParser.calPage(html) else { throw PortalError.unexpected("Unexpected calibration page.") }
        return page
    }

    /// Close the portal without touching Wi-Fi (sensor already set up). It reports right after.
    func exit() async {
        _ = try? await get("exit")
    }

    /// Last step: the sensor saves Wi-Fi, closes its hotspot, joins the home network and reports.
    func joinWiFi(ssid: String, password: String) async throws {
        _ = try await post("wifisave", form: ["s": ssid, "p": password])
    }
}

/// HTML scraping of WiFiManager pages. Pure functions, unit-tested (Tests/PortalParserTests.swift).
enum PortalParser {
    struct CalPage: Equatable, Sendable {
        var pct: Int
        var rawMv: Int
        var message: String?
        var calibrated: Bool
        var ok: Bool { message.map { !$0.contains("⚠") } ?? true }
    }

    static func matches(_ pattern: String, in s: String) -> [[String]] {
        guard let re = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive, .dotMatchesLineSeparators])
        else { return [] }
        let ns = s as NSString
        return re.matches(in: s, range: NSRange(location: 0, length: ns.length)).map { m in
            (0..<m.numberOfRanges).map { i in
                let r = m.range(at: i)
                return r.location == NSNotFound ? "" : ns.substring(with: r)
            }
        }
    }

    /// <input id='url' name='url' maxlength='160' value='https://x' > -> ["url": "https://x"]
    static func inputValues(_ html: String) -> [String: String] {
        var out: [String: String] = [:]
        for tag in matches("<input\\b[^>]*>", in: html) {
            let t = tag[0]
            guard let name = matches("\\bname\\s*=\\s*(['\"])(.*?)\\1", in: t).first?[2], !name.isEmpty else { continue }
            let value = matches("\\bvalue\\s*=\\s*(['\"])(.*?)\\1", in: t).first?[2] ?? ""
            out[name] = unescape(value)
        }
        return out
    }

    /// data-ssid='MyWifi' entries of the /wifi page, strongest first (page order), without duplicates.
    static func ssids(_ html: String) -> [String] {
        var seen = Set<String>()
        return matches("data-ssid\\s*=\\s*(['\"])(.*?)\\1", in: html).compactMap { m in
            let s = unescape(m[2])
            return s.isEmpty || !seen.insert(s).inserted ? nil : s
        }
    }

    static func calPage(_ html: String) -> CalPage? {
        guard let pct = matches("class='big'>\\s*(\\d+)\\s*%", in: html).first.flatMap({ Int($0[1]) }),
              let mv = matches("raw\\s+(\\d+)\\s*mV", in: html).first.flatMap({ Int($0[1]) })
        else { return nil }
        var msg = matches("class='msg'>(.*?)</div>", in: html).first?[1]
        msg = msg.map { unescape($0.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)) }
        let calibrated = !html.contains("not yet calibrated")
        return CalPage(pct: pct, rawMv: mv, message: msg, calibrated: calibrated)
    }

    static func unescape(_ s: String) -> String {
        var r = s
        for (a, b) in [("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&apos;", "'"),
                       ("&#10004;", "✔"), ("&#9888;", "⚠"), ("&middot;", "·"), ("&#160;", " "), ("&amp;", "&")] {
            r = r.replacingOccurrences(of: a, with: b)
        }
        return r
    }

    static func formEncode(_ form: [String: String]) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return form.sorted { $0.key < $1.key }.map { k, v in
            "\(k.addingPercentEncoding(withAllowedCharacters: allowed)!)=\(v.addingPercentEncoding(withAllowedCharacters: allowed)!)"
        }.joined(separator: "&")
    }
}
