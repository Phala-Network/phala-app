// Phala in the iPhone's share sheet. It seals what the user shares to the app's
// key and leaves it in the folder that both have: `ext/phone-host/src/shared.rs`
// has the format and takes it from there. iOS lets no share sheet open its app,
// so it says to open Phala.
import CryptoKit
import ImageIO
import UIKit
import UniformTypeIdentifiers

@objc(ShareViewController)
final class ShareViewController: UIViewController {
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        Task {
            let (title, message) = await share()
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: String(localized: "ok"), style: .default) { _ in
                self.extensionContext?.completeRequest(returningItems: nil)
            })
            present(alert, animated: true)
        }
    }

    private func share() async -> (String, String) {
        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        guard let mailbox = Mailbox() else {
            return (String(localized: "first.title"), String(localized: "first.text"))
        }
        do {
            for provider in items.flatMap({ $0.attachments ?? [] }) {
                try await mailbox.add(provider)
            }
            try mailbox.deliver()
            return (String(localized: "ready.title"), String(localized: "ready.text"))
        } catch {
            mailbox.discard()
            return (String(localized: "failed.title"), String(localized: "failed.text"))
        }
    }
}

private struct Unreadable: Error {}

/// Items for the app, which sees none of them before all are there.
private final class Mailbox {
    private static let largest = 50 * 1024 * 1024
    private let folder: URL
    private let key: Curve25519.KeyAgreement.PublicKey
    private let started = Int(Date().timeIntervalSince1970 * 1000)
    private var parts: [URL] = []

    /// Nothing before the app was opened for the first time, which makes the key.
    init?() {
        guard let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.phala.app"),
              let data = try? Data(contentsOf: group.appendingPathComponent("Shared/key")),
              let key = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: data)
        else { return nil }
        folder = group.appendingPathComponent("Shared")
        self.key = key
    }

    func add(_ provider: NSItemProvider) async throws {
        let types = provider.registeredContentTypes
        let isFile = types.contains { $0.conforms(to: .fileURL) }
        // The app sends no HEIC, and most apps have a JPEG of it too.
        if let image = types.first(where: { $0.conforms(to: .jpeg) || $0.conforms(to: .png) }) ?? types.first(where: { $0.conforms(to: .image) }) {
            try await add(provider, as: image)
        } else if !isFile, provider.canLoadObject(ofClass: URL.self) {
            try await add(text: load(URL.self, of: provider).absoluteString)
        } else if !isFile, provider.canLoadObject(ofClass: String.self) {
            try await add(text: load(String.self, of: provider))
        } else if let type = types.first(where: { !$0.conforms(to: .url) }) {
            try await add(provider, as: type)
        } else {
            throw Unreadable()
        }
    }

    func deliver() throws {
        for part in parts {
            try FileManager.default.moveItem(at: part, to: part.deletingPathExtension().appendingPathExtension("shared"))
        }
    }

    func discard() {
        for part in parts { try? FileManager.default.removeItem(at: part) }
    }

    private func add(text: String) throws {
        try seal(name: "", content: Data(text.utf8))
    }

    /// The system deletes its copy of the file when the block returns.
    private func add(_ provider: NSItemProvider, as type: UTType) async throws {
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            _ = provider.loadFileRepresentation(for: type) { url, _, error in
                done.resume(with: Result {
                    guard let url else { throw error ?? Unreadable() }
                    if type.conforms(to: .heic) || type.conforms(to: .heif) {
                        let name = url.deletingPathExtension().appendingPathExtension("jpg").lastPathComponent
                        try self.seal(name: name, content: Self.jpeg(url))
                    } else {
                        guard let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= Self.largest else { throw Unreadable() }
                        try self.seal(name: url.lastPathComponent, content: Data(contentsOf: url, options: .mappedIfSafe))
                    }
                })
            }
        }
    }

    private func load<T>(_ type: T.Type, of provider: NSItemProvider) async throws -> T
    where T: _ObjectiveCBridgeable, T._ObjectiveCType: NSItemProviderReading {
        try await withCheckedThrowingContinuation { done in
            _ = provider.loadObject(ofClass: type) { value, error in
                done.resume(with: Result {
                    guard let value else { throw error ?? Unreadable() }
                    return value
                })
            }
        }
    }

    /// The size and quality that the app's own photo picker gives.
    private static func jpeg(_ url: URL) throws -> Data {
        let size = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2048,
        ] as CFDictionary
        let data = NSMutableData()
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, size),
              let jpeg = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
        else { throw Unreadable() }
        CGImageDestinationAddImage(jpeg, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        guard CGImageDestinationFinalize(jpeg) else { throw Unreadable() }
        return data as Data
    }

    private func seal(name: String, content: Data) throws {
        var sender = try HPKE.Sender(recipientKey: key, ciphersuite: .Curve25519_SHA256_ChachaPoly, info: Data("Phala shared item 1".utf8))
        let sealedName = try sender.seal(Data(name.utf8))
        var item = sender.encapsulatedKey
        withUnsafeBytes(of: UInt32(sealedName.count).bigEndian) { item.append(contentsOf: $0) }
        item.append(sealedName)
        let part = folder.appendingPathComponent(String(format: "%lld-%03d.part", started, parts.count))
        parts.append(part)
        try item.write(to: part, options: .withoutOverwriting)
        let file = try FileHandle(forWritingTo: part)
        defer { try? file.close() }
        try file.seekToEnd()
        try file.write(contentsOf: sender.seal(content))
    }
}
