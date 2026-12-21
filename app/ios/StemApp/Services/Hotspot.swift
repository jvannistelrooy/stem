import Foundation
import NetworkExtension

/// Joins the sensor's WPA2 setup hotspot "Stem-XXXXXX" (needs the Hotspot Configuration entitlement).
/// Uses the SSID prefix, so the user only types the setup password from the unit's label.
enum Hotspot {
    static let prefix = "Stem-"

    enum JoinError: LocalizedError {
        case failed(String)
        var errorDescription: String? {
            if case let .failed(m) = self { return m }
            return nil
        }
    }

    static func join(password: String, ssid: String? = nil) async throws {
        let conf: NEHotspotConfiguration
        if let ssid, !ssid.isEmpty {
            conf = NEHotspotConfiguration(ssid: ssid, passphrase: password, isWEP: false)
        } else {
            conf = NEHotspotConfiguration(ssidPrefix: prefix, passphrase: password, isWEP: false)
        }
        conf.joinOnce = true  // iOS drops it when the app leaves the foreground or the sensor closes the hotspot
        do {
            try await NEHotspotConfigurationManager.shared.apply(conf)
        } catch let e as NSError where e.domain == NEHotspotConfigurationErrorDomain {
            switch NEHotspotConfigurationError(rawValue: e.code) {
            case .alreadyAssociated?: return
            case .userDenied?: throw JoinError.failed("You declined joining the sensor's Wi-Fi.")
            case .invalidWPAPassphrase?: throw JoinError.failed("The setup password must be 8 characters or more.")
            default:
                throw JoinError.failed("Couldn't join the sensor's Wi-Fi. Is it in setup mode (plug in USB-C, LED blinking slowly)? Check the password on the label.")
            }
        }
        // iOS reports success as soon as it *starts* joining; give DHCP a moment.
        try await Task.sleep(for: .seconds(2))
    }

    static func leave() {
        NEHotspotConfigurationManager.shared.getConfiguredSSIDs { ssids in
            for s in ssids where s.hasPrefix(prefix) {
                NEHotspotConfigurationManager.shared.removeConfiguration(forSSID: s)
            }
        }
    }
}
