// swiftc -parse-as-library scripts/map-voice-quota.swift -o ~/.local/bin/map-voice-quota
// 只把公钥交给接入台。私钥始终由当前 macOS 用户的钥匙串管理。
import Foundation
import Security
import LocalAuthentication

struct Problem: Error {
    let detail: String
    init(_ detail: String) { self.detail = detail }
}

extension Data {
    var url64: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

enum Device {
    static let tag = Data("net.ebcone.map.voice-write.v1".utf8)

    static func key(prepare: Bool) throws -> SecKey {
        let context = LAContext()
        context.interactionNotAllowed = true
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey, kSecAttrApplicationTag as String: tag,
            kSecAttrKeyClass as String: kSecAttrKeyClassPrivate, kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecUseAuthenticationContext as String: context, kSecReturnRef as String: true
        ]
        var ref: CFTypeRef?
        let result = SecItemCopyMatching(query as CFDictionary, &ref)
        if result == errSecSuccess, let ref { return ref as! SecKey }
        guard result == errSecItemNotFound && prepare else {
            throw Problem("设备签名不可用（\(result)），请检查当前用户的钥匙串和设备登记状态。")
        }
        let attrs: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits as String: 256,
            kSecPrivateKeyAttrs as String: [
                kSecAttrApplicationTag as String: tag, kSecAttrLabel as String: "MAP 语音写入额度",
                kSecAttrIsPermanent as String: true, kSecAttrIsExtractable as String: false,
                kSecAttrSynchronizable as String: false,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            ] as [String: Any]
        ]
        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(attrs as CFDictionary, &error) else {
            throw Problem("无法在钥匙串创建设备签名（\(error?.takeRetainedValue()._code ?? -1)）。")
        }
        return key
    }

    static func sign(_ message: String, using key: SecKey) throws -> Data {
        var error: Unmanaged<CFError>?
        guard let sig = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256,
                                              Data(message.utf8) as CFData, &error) else {
            throw Problem("钥匙串无法无交互签名（\(error?.takeRetainedValue()._code ?? -1)）。")
        }
        return sig as Data
    }

    static func check(_ key: SecKey) throws -> String {
        let challenge = "MAP device self-check " + UUID().uuidString
        let sig = try sign(challenge, using: key)
        guard let pub = SecKeyCopyPublicKey(key),
              let raw = SecKeyCopyExternalRepresentation(pub, nil) as Data?, raw.count == 65,
              SecKeyVerifySignature(pub, .ecdsaSignatureMessageX962SHA256, Data(challenge.utf8) as CFData,
                                    sig as CFData, nil) else { throw Problem("设备签名自检未通过。") }
        return "mq1." + raw.url64
    }
}

struct Snapshot: Decodable {
    let baseLimit: Int
    let current: Int
    let revision: String
    let dayUtc: String
    let expiresAt: String?
}
struct Envelope: Decodable { let success: Bool; let data: Snapshot? }

final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

@main
struct VoiceQuota {
    static let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/MAPVoiceQuota")
    static let target = directory.appendingPathComponent("binding")
    static let endpoint = URL(string: "https://map.ebcone.net/api/mcp-console/voice-write/execute")!

    static func validId(_ s: String) -> Bool {
        s.utf8.count == 32 && s.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func readTarget() throws -> String {
        guard let ref = try? String(contentsOf: target, encoding: .utf8) else {
            throw Problem("尚未完成设备绑定。")
        }
        return ref
    }

    static func request(_ binding: String, key: SecKey, boost: Snapshot? = nil) async throws -> Snapshot {
        let parts = binding.components(separatedBy: ".")
        guard parts.count == 2 && parts.allSatisfy(validId) else { throw Problem("绑定编号格式无效。") }
        let time = Date()
        let utc = ISO8601DateFormatter().string(from: time).prefix(10)
        if let boost {
            guard boost.dayUtc == utc, boost.current == 200, validId(boost.revision) else {
                throw Problem("日期或额度已变化，未提交放行。")
            }
        }
        let command = boost.map { "boost." + $0.revision } ?? "status.-"
        let payload = "MapVoiceV1 \(binding).\(command).\(Int(time.timeIntervalSince1970))"
        var req = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue(payload + "." + (try Device.sign(payload, using: key)).url64, forHTTPHeaderField: "Authorization")
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieStorage = nil
        cfg.urlCredentialStorage = nil
        cfg.urlCache = nil
        let session = URLSession(configuration: cfg, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200, let body = try? JSONDecoder().decode(Envelope.self, from: data),
              body.success, let state = body.data, state.baseLimit == 200, validId(state.revision) else {
            throw Problem("未能确认额度（HTTP \(status)），请核对授权并用 status 查询，勿重复提交。")
        }
        return state
    }

    static func run(_ args: [String]) async throws {
        if args == ["prepare"] || args == ["check"] {
            let code = try Device.check(Device.key(prepare: args == ["prepare"]))
            print(args == ["prepare"] ? code : "设备无交互签名自检通过。")
            return
        }
        let bind = args.count == 2 && args[0] == "bind"
        let boost = args.count == 3 && args[0] == "boost" && args[1] == "--today"
        guard bind || boost || args == ["status"] else {
            throw Problem("用法 map-voice-quota prepare | check | bind <绑定编号> | status | boost --today <UTC 日期 YYYY-MM-DD>")
        }
        let ref = try bind ? args[1] : readTarget()
        let key = try Device.key(prepare: false)
        var state = try await request(ref, key: key)
        if bind {
            if let existing = try? readTarget(), existing.prefix(32) != ref.prefix(32) {
                throw Problem("这台设备已绑定另一客户端，未覆盖。")
            }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                   attributes: [.posixPermissions: 0o700])
            try Data(ref.utf8).write(to: target, options: .atomic)
            print("只读核验通过，已保存绑定编号。")
        } else if boost {
            guard args[2] == state.dayUtc else { throw Problem("请求日期与服务器当前 UTC 日期不符，未提交放行。") }
            if state.current == 200 {
                _ = try await request(ref, key: key, boost: state)
                state = try await request(ref, key: key)
                guard state.dayUtc == args[2], state.current == 500, state.expiresAt != nil else {
                    throw Problem("放行后状态已变化，请查放行记录。")
                }
            } else if state.current != 500 {
                throw Problem("已有其他临时额度，未覆盖。")
            }
        }
        print("UTC \(state.dayUtc) · 每日基础 \(state.baseLimit) 次 · 当前写入上限 \(state.current) 次" +
              (state.expiresAt.map { " · 到期 \($0)" } ?? " · 无临时放行"))
    }

    static func main() async {
        do { try await run(Array(CommandLine.arguments.dropFirst())) }
        catch {
            let text = (error as? Problem)?.detail ?? "操作未能确认，请用 status 检查。不会自动重试放行。"
            FileHandle.standardError.write(Data((text + "\n").utf8))
            exit(1)
        }
    }
}
