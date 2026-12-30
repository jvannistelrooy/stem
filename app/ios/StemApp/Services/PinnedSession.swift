import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking  // Linux (CI checks only)
#endif
#if canImport(CryptoKit)
import CryptoKit
#endif

/// Sessions for a relay with its own certificate (home network, no domain). The pairing QR code carries the
/// certificate's SHA-256, and only a server showing exactly that certificate is accepted.
/// Without a fingerprint, iOS checks the certificate as usual.
enum PinnedSession {
    static func session(fingerprint: String?) -> URLSession {
        guard let fingerprint else { return .shared }
        lock.lock()
        defer { lock.unlock() }
        if let s = cache[fingerprint] { return s }
        let s = URLSession(configuration: .ephemeral, delegate: PinDelegate(fingerprint: fingerprint), delegateQueue: nil)
        cache[fingerprint] = s
        return s
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var cache: [String: URLSession] = [:]
}

private final class PinDelegate: NSObject, URLSessionDelegate {
    let fingerprint: String
    init(fingerprint: String) { self.fingerprint = fingerprint }

    #if canImport(CryptoKit)
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first
        else { return completionHandler(.cancelAuthenticationChallenge, nil) }
        let digest = SHA256.hash(data: SecCertificateCopyData(leaf) as Data).map { String(format: "%02x", $0) }.joined()
        if digest == fingerprint {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }
    #endif
}
