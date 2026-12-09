import AppKit
import Darwin
import Foundation

// Only the browser instance which launched a native messaging bridge is sampled.
struct Tab: Codable {
    let id: Int
    let title: String
    let discarded: Bool
    let documentId: String?
    let rendererIds: [Int]
    let complete: Bool
}

struct Snapshot: Decodable {
    let browserPID: Int32
    let profileId: String
    let tabs: [Tab]
    var browserStart: UInt64? = nil
    var detailVersion: Int? = nil
}

struct Client {
    let snapshot: Snapshot
    let browserStart: UInt64
    let received: Double
}

struct ProcessSample {
    let pid: Int32
    let start: UInt64
    let bytes: Int64
    let rendererID: Int?
    let role: String
    var identity: String { "\(pid).\(start)" }
}

private func usage(_ pid: Int32) -> rusage_info_v0? {
    var info = rusage_info_v0()
    let rc = withUnsafeMutablePointer(to: &info) { ptr in
        proc_pid_rusage(pid, RUSAGE_INFO_V0,
            UnsafeMutableRawPointer(ptr).assumingMemoryBound(to: rusage_info_t?.self))
    }
    return rc == 0 && info.ri_proc_start_abstime != 0 ? info : nil
}

private func executable(_ pid: Int32) -> String? {
    var path = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
    guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { return nil }
    return String(cString: path)
}

private func browserApplication(_ pid: Int32) -> String? {
    guard let path = executable(pid) else { return nil }
    let name = URL(fileURLWithPath: path).lastPathComponent
    let valid = ["Google Chrome", "Google Chrome Beta", "Google Chrome Dev",
                 "Google Chrome Canary", "Google Chrome for Testing", "Chromium"]
    guard valid.contains(name) else { return nil }
    let suffix = "Contents/MacOS/" + name
    if path.hasSuffix(".app/" + suffix) {
        return String(path.dropLast(suffix.count))
    }
    // An updated browser can keep running from a macOS code-sign clone.
    // Its child renderers still belong to the original application bundle.
    guard path.contains(".code_sign_clone/"), path.hasSuffix(".app.bundle/" + suffix),
          let app = NSRunningApplication(processIdentifier: pid),
          let bundle = app.bundleURL, bundle.pathExtension == "app",
          app.executableURL == bundle.appendingPathComponent(suffix) else { return nil }
    return bundle.path + "/"
}

private func childrenByParent() -> [Int32: [Int32]] {
    var mib = [CTL_KERN, KERN_PROC, KERN_PROC_UID, Int32(getuid())]
    let stride = MemoryLayout<kinfo_proc>.stride
    for _ in 0..<3 {
        var length = 0
        guard sysctl(&mib, 4, nil, &length, nil, 0) == 0 else { break }
        var entries = [kinfo_proc](repeating: kinfo_proc(), count: length / stride + 64)
        length = entries.count * stride
        guard sysctl(&mib, 4, &entries, &length, nil, 0) == 0 else { continue }
        var result: [Int32: [Int32]] = [:]
        for entry in entries.prefix(length / stride) {
            result[entry.kp_eproc.e_ppid, default: []].append(entry.kp_proc.p_pid)
        }
        return result
    }
    return [:]
}

private let argumentLimit: Int = {
    var result: Int32 = 0
    var length = MemoryLayout.size(ofValue: result)
    let rc = sysctlbyname("kern.argmax", &result, &length, nil, 0)
    return rc == 0 && result > 0 ? Int(result) : 262144
}()

private struct ProcessRole {
    let start: UInt64
    let role: String
    let rendererID: Int?
}

private func identifyHelper(_ pid: Int32, start: UInt64) -> ProcessRole {
    var mib = [CTL_KERN, KERN_PROCARGS2, pid]
    var length = argumentLimit
    var bytes = [UInt8](repeating: 0, count: length)
    let rc = sysctl(&mib, 3, &bytes, &length, nil, 0)
    let unknown = ProcessRole(start: start, role: "其他辅助进程", rendererID: nil)
    guard rc == 0, length > 4 else { return unknown }

    let argc = bytes.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) }
    guard argc > 0, argc < 32768 else { return unknown }
    // kern.procargs2 returns argc, the executable path, padding, argv, then env.
    var cursor = 4
    while cursor < length && bytes[cursor] != 0 { cursor += 1 }
    while cursor < length && bytes[cursor] == 0 { cursor += 1 }
    var type = ""
    var renderer: Int?
    for _ in 0..<argc {
        guard cursor < length else { break }
        let begin = cursor
        while cursor < length && bytes[cursor] != 0 { cursor += 1 }
        let arg = bytes[begin..<cursor]
        if arg.starts(with: "--type=".utf8) {
            type = String(decoding: arg.dropFirst(7), as: UTF8.self)
        } else if arg.starts(with: "--renderer-client-id=".utf8) {
            renderer = Int(String(decoding: arg.dropFirst(21), as: UTF8.self))
        }
        cursor += 1
    }
    switch type {
    case "renderer": return ProcessRole(start: start, role: "未归属渲染进程", rendererID: renderer)
    case "gpu-process": return ProcessRole(start: start, role: "GPU 进程", rendererID: nil)
    case "utility": return ProcessRole(start: start, role: "浏览器服务", rendererID: nil)
    default: return unknown
    }
}

struct Scanner {
    private var roles: [Int32: ProcessRole] = [:]

    mutating func sample(_ clients: [Client]) -> [Int32: [ProcessSample]] {
        let tree = childrenByParent()
        var nextRoles: [Int32: ProcessRole] = [:]
        var result: [Int32: [ProcessSample]] = [:]
        for client in clients {
            let browser = client.snapshot.browserPID
            guard result[browser] == nil,
                  let root = browserApplication(browser),
                  let rootUsage = usage(browser),
                  rootUsage.ri_proc_start_abstime == client.browserStart else { continue }
            var processes: [ProcessSample] = []
            var pending = [browser]
            var visited = Set<Int32>()
            while let pid = pending.popLast() {
                guard visited.insert(pid).inserted else { continue }
                let metric: rusage_info_v0
                let role: ProcessRole
                if pid == browser {
                    metric = rootUsage
                    role = ProcessRole(start: metric.ri_proc_start_abstime, role: "浏览器主进程", rendererID: nil)
                } else {
                    guard let info = usage(pid) else { continue }
                    metric = info
                    if let saved = roles[pid], saved.start == info.ri_proc_start_abstime {
                        role = saved
                    } else {
                        // Skip native-messaging hosts and other descendants launched by Chrome.
                        guard executable(pid)?.hasPrefix(root) == true else { continue }
                        role = identifyHelper(pid, start: info.ri_proc_start_abstime)
                    }
                    nextRoles[pid] = role
                }
                pending.append(contentsOf: tree[pid] ?? [])
                processes.append(ProcessSample(pid: pid, start: metric.ri_proc_start_abstime,
                    bytes: Int64(clamping: metric.ri_phys_footprint),
                    rendererID: role.rendererID, role: role.role))
            }
            result[browser] = processes
        }
        roles = nextRoles
        return result
    }
}

struct Row: Encodable {
    var id: String
    var title: String
    var kind: String
    var bytes: Int64?
    var delta: Int64?
    var observedSeconds: Int?
    var documentId: String?
    var history: [Int64?] = []
    var alert = false
    var members: [String] = []

    enum CodingKeys: String, CodingKey { case id, title, kind, bytes, delta, observedSeconds, documentId, history, alert, members }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(title, forKey: .title)
        try c.encode(kind, forKey: .kind)
        try c.encode(bytes, forKey: .bytes)
        try c.encode(delta, forKey: .delta)
        try c.encode(observedSeconds, forKey: .observedSeconds)
        try c.encodeIfPresent(documentId, forKey: .documentId)
        try c.encode(history, forKey: .history)
        try c.encode(alert, forKey: .alert)
        try c.encode(members, forKey: .members)
    }
}

struct Draft {
    var row: Row
    var signature: String
    var canAlert = true
}

private struct TabRecord {
    let tab: Tab
    let generation: String
}

func attribute(_ clients: [Client], _ samples: [Int32: [ProcessSample]]) -> [Draft] {
    var result: [Draft] = []
    for (browser, processes) in samples {
        guard let browserStart = processes.first(where: { $0.pid == browser })?.start else { continue }
        let sessions = clients.filter { $0.snapshot.browserPID == browser && $0.browserStart == browserStart }
        var records: [String: TabRecord] = [:]
        var owners: [Int: Set<String>] = [:]
        var renderers: [Int: [ProcessSample]] = [:]
        for process in processes {
            if let rid = process.rendererID { renderers[rid, default: []].append(process) }
        }
        for client in sessions {
            for tab in client.snapshot.tabs {
                let key = "\(browser)/\(client.browserStart)/\(client.snapshot.profileId)/\(tab.id)"
                records[key] = TabRecord(tab: tab, generation: tab.documentId ?? "-")
                if !tab.discarded {
                    for rid in tab.rendererIds { owners[rid, default: []].insert(key) }
                }
            }
        }
        let measured = Set(records.compactMap { id, record -> String? in
            let t = record.tab
            return !t.discarded && t.complete && t.documentId != nil && !t.rendererIds.isEmpty &&
                   t.rendererIds.allSatisfy { renderers[$0]?.count == 1 } ? id : nil
        })
        var single: [String: [ProcessSample]] = [:]
        var shared: [[String]: [ProcessSample]] = [:]
        var neighbors: [String: [String]] = [:]
        var systems: [String: [ProcessSample]] = [:]
        for process in processes {
            guard let rid = process.rendererID, renderers[rid]?.count == 1,
                  let ids = owners[rid], !ids.isEmpty else {
                systems[process.role, default: []].append(process)
                continue
            }
            if ids.count > 1 {
                let group = ids.sorted()
                shared[group, default: []].append(process)
                // The shared row lists everyone. Keep per-page previews bounded
                // when hundreds of same-site tabs share a renderer.
                for id in group {
                    var preview = neighbors[id] ?? []
                    for other in group.prefix(5) where other != id && preview.count < 4 {
                        if !preview.contains(other) { preview.append(other) }
                    }
                    neighbors[id] = preview
                }
            } else if let owner = ids.first, measured.contains(owner) {
                single[owner, default: []].append(process)
            } else {
                systems["归属不完整的渲染进程", default: []].append(process)
            }
        }
        for (id, record) in records {
            let t = record.tab
            let kind = t.discarded ? "discarded" : (measured.contains(id) ? "page" : "unknown")
            let exclusive = single[id] ?? []
            let related = Set(t.rendererIds).flatMap { renderers[$0] ?? [] }
                .map(\.identity).sorted().joined(separator: ",")
            let others = neighbors[id] ?? []
            var members = others.prefix(3).compactMap { records[$0]?.tab.title }
            if others.count > 3 { members.append("…") }
            let row = Row(id: id, title: t.title, kind: kind,
                bytes: exclusive.isEmpty ? nil : exclusive.reduce(0) { $0 + $1.bytes },
                documentId: t.documentId, members: members)
            let ownership = exclusive.map(\.identity).sorted().joined(separator: ",")
            result.append(Draft(row: row, signature: "\(record.generation);\(related);\(ownership)"))
        }
        for (ids, ps) in shared {
            let members = ids.compactMap { records[$0]?.tab.title }
            let groupID = "shared:" + ids.joined(separator: ",")
            let documents = ids.map { records[$0]?.generation ?? "-" }
            let row = Row(id: groupID, title: "\(ids.count) 个标签共享", kind: "shared",
                bytes: ps.reduce(0) { $0 + $1.bytes }, members: members)
            result.append(Draft(row: row, signature: (documents + ps.map(\.identity).sorted()).joined(separator: ";"),
                                canAlert: ids.allSatisfy { measured.contains($0) }))
        }
        for (role, ps) in systems {
            let row = Row(id: "other:\(browser):\(role)", title: role, kind: "other",
                          bytes: ps.reduce(0) { $0 + $1.bytes })
            result.append(Draft(row: row, signature: ps.map(\.identity).sorted().joined(separator: ";")))
        }
    }
    return result.sorted { $0.row.id < $1.row.id }
}

private struct Point { let time: Double; let bytes: Int64 }
private struct Series {
    let signature: String
    let startedAt: Double
    var points: [Point] = []
}

struct AlertSettings: Decodable, Equatable {
    let growthMB: Int
    let growthPercent: Int
    static let defaults = AlertSettings(growthMB: 100, growthPercent: 20)

    static func read(from url: URL) -> AlertSettings {
        guard let data = try? Data(contentsOf: url),
              let value = try? JSONDecoder().decode(AlertSettings.self, from: data),
              (1...10_000).contains(value.growthMB), (1...1000).contains(value.growthPercent) else {
            return .defaults
        }
        return value
    }
}

struct Trends {
    private var series: [String: Series] = [:]

    mutating func update(_ drafts: [Draft], now: Double, settings: AlertSettings = .defaults) -> [Row] {
        var next: [String: Series] = [:]
        let rows = drafts.map { draft -> Row in
            var row = draft.row
            guard let bytes = row.bytes else { return row }
            let sample = Point(time: now, bytes: bytes)
            var value = series[row.id] ?? Series(signature: draft.signature, startedAt: sample.time)
            if value.signature != draft.signature ||
               value.points.last.map({ now - $0.time > 12 || now <= $0.time }) == true {
                value = Series(signature: draft.signature, startedAt: sample.time)
            }
            value.points.removeAll { $0.time < now - 910 }
            value.points.append(sample)
            row.observedSeconds = Int(sample.time - value.startedAt)
            // Keep all sampling points for the baseline. The floating window only
            // needs a short series, particularly with thousands of tabs open.
            let step = max(1, (value.points.count + 58) / 60)
            row.history = stride(from: 0, to: value.points.count - 1, by: step).map { value.points[$0].bytes }
            row.history.append(bytes)
            if let first = value.points.first(where: { $0.time >= now - 905 }), first.time <= now - 895 {
                row.delta = bytes - first.bytes
                if draft.canAlert && (row.kind == "page" || row.kind == "shared") {
                    let lows: [Int64] = (0..<3).compactMap { slot in
                        let end = now - Double(2 - slot) * 300
                        let list = value.points.filter { $0.time > end - 300 && $0.time <= end }
                                               .map(\.bytes).sorted()
                        return list.count >= 48 ? list[list.count / 5] : nil
                    }
                    if lows.count == 3 {
                        let increase = lows[2] - lows[0]
                        let requiredBytes = Int64(settings.growthMB) * 1_000_000
                        let requiredRatio = Double(settings.growthPercent) / 100
                        row.alert = lows[1] > lows[0] && lows[2] > lows[1] &&
                            increase >= requiredBytes && Double(increase) >= requiredRatio * Double(max(1, lows[0]))
                    }
                }
            }
            next[row.id] = value
            return row
        }
        series = next
        return rows
    }
}

struct Response: Encodable {
    let updatedAt: Int64
    let connected: Bool
    let rows: [Row]
    let tabCount: Int
}

private let interval = 5.0
private let staleWindow = 35.0
private func now() -> Double { Date().timeIntervalSince1970 }
private let ok = Data("{\"ok\":true}\n".utf8)
private let invalid = Data("{\"ok\":false,\"error\":\"invalid request\"}\n".utf8)

private func detailJSON(_ body: [String: Any]) -> Data {
    guard var data = try? JSONSerialization.data(withJSONObject: body) else { return invalid }
    data.append(10)
    return data
}

private struct DetailTarget: Equatable {
    let browser: Int32
    let start: UInt64
    let profile: String
    let tab: Int
    let document: String
    var clientKey: String { "\(browser)/\(profile)" }
}

private struct DetailResult: Decodable {
    let browserPID: Int32
    let browserStart: UInt64?
    let profileId: String
    let requestId: String
    let tabId: Int
    let documentId: String
    let status: String
    let data: DetailData?
    let error: String?
}

private struct DetailData: Decodable {
    private struct Key: CodingKey {
        let stringValue: String
        var intValue: Int? { nil }
        init?(intValue: Int) { return nil }
        init(stringValue: String) { self.stringValue = stringValue }
    }
    private struct Resource: Decodable {
        let type: String
        let count: Int64
        let measuredCount: Int64
        let bytes: Int64
        let largestBytes: Int64
    }
    private static let metrics: Set<String> = ["jsHeapUsedBytes", "jsHeapTotalBytes", "embedderHeapUsedBytes",
        "backingStorageBytes", "documents", "nodes", "jsEventListeners", "sampledAt"]
    private static let groups: Set<String> = ["Image", "Script", "Stylesheet", "Font", "Media", "Document", "Other"]
    private static let limit: Int64 = 9_007_199_254_740_991
    let values: [String: Any]

    init(from decoder: Decoder) throws {
        let input = try decoder.container(keyedBy: Key.self)
        var output: [String: Any] = [:]
        for key in input.allKeys {
            if try input.decodeNil(forKey: key) { continue }
            switch key.stringValue {
            case "resources":
                var list = try input.nestedUnkeyedContainer(forKey: key)
                var groups: [[String: Any]] = []
                var types = Set<String>()
                while !list.isAtEnd {
                    guard groups.count < Self.groups.count else { throw ServiceError("Too many resource groups.") }
                    let r = try list.decode(Resource.self)
                    guard Self.groups.contains(r.type), types.insert(r.type).inserted,
                          (0...Self.limit).contains(r.count), (0...r.count).contains(r.measuredCount),
                          (0...Self.limit).contains(r.bytes), (0...r.bytes).contains(r.largestBytes)
                    else { throw ServiceError("Invalid resource aggregate.") }
                    groups.append(["type": r.type, "count": r.count, "measuredCount": r.measuredCount,
                                   "bytes": r.bytes, "largestBytes": r.largestBytes])
                }
                output[key.stringValue] = groups
            case "resourcesTruncated":
                output[key.stringValue] = try input.decode(Bool.self, forKey: key)
            case "frameCount", "resourceCount":
                let number = try input.decode(Int64.self, forKey: key)
                guard (0...Self.limit).contains(number) else { throw ServiceError("Invalid aggregate count.") }
                output[key.stringValue] = number
            default:
                guard Self.metrics.contains(key.stringValue) else { throw ServiceError("Unknown detail metric.") }
                let number = try input.decode(Double.self, forKey: key)
                guard number.isFinite, number >= 0, number <= Double(Self.limit) else {
                    throw ServiceError("Invalid detail metric.")
                }
                output[key.stringValue] = number
            }
        }
        values = output
    }
}

private struct DetailQueue {
    private enum State {
        case queued, sent, complete([String: Any]), failed(String)
        var pending: Bool {
            switch self { case .queued, .sent: return true; default: return false }
        }
    }
    private struct Job {
        let target: DetailTarget
        let created: Double
        var expires: Double
        var state: State
    }
    private var jobs: [String: Job] = [:]
    private static let errors: Set<String> = ["permission_required", "extension_outdated", "tab_unavailable",
        "document_changed", "debugger_busy", "restricted_page", "timeout", "unsupported", "analysis_failed",
        "disconnected", "busy", "expired"]

    // Run also on every snapshot: a navigation away and back must invalidate the old request.
    mutating func reconcile(_ clients: [String: Client], at time: Double) {
        for (id, var job) in jobs {
            if time < job.created || (!job.state.pending && time >= job.expires) {
                jobs.removeValue(forKey: id)
                continue
            }
            if case .failed = job.state { continue }
            let target = job.target
            let error: String?
            if let client = clients[target.clientKey], client.browserStart == target.start,
                      time >= client.received, time - client.received < staleWindow {
                if let tab = client.snapshot.tabs.first(where: { $0.id == target.tab }), !tab.discarded {
                    if (client.snapshot.detailVersion ?? 0) < 1 { error = "extension_outdated" }
                    else if tab.documentId != target.document { error = "document_changed" }
                    else { error = job.state.pending && time >= job.expires ? "timeout" : nil }
                } else { error = "tab_unavailable" }
            } else { error = "disconnected" }
            if let error {
                job.state = .failed(error)
                job.expires = time + 120
                jobs[id] = job
            }
        }
    }

    mutating func request(rowId: String, documentId: String?, clients: [String: Client], at time: Double,
                          liveStart: (Int32) -> UInt64?) -> Data {
        let parts = rowId.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 4, let browser = Int32(parts[0]), let start = UInt64(parts[1]),
              let tabId = Int(parts[3]), let client = clients["\(browser)/\(parts[2])"], liveStart(browser) == start,
              client.browserStart == start, time >= client.received, time - client.received < staleWindow,
              let tab = client.snapshot.tabs.first(where: { $0.id == tabId }), !tab.discarded else {
            return detailJSON(["ok": false, "error": "tab_unavailable"])
        }
        guard (client.snapshot.detailVersion ?? 0) >= 1 else {
            return detailJSON(["ok": false, "error": "extension_outdated"])
        }
        guard let document = tab.documentId, !document.isEmpty else {
            return detailJSON(["ok": false, "error": "tab_unavailable"])
        }
        guard documentId == nil || document == documentId else {
            return detailJSON(["ok": false, "error": "document_changed"])
        }
        let target = DetailTarget(browser: browser, start: start, profile: client.snapshot.profileId,
                                  tab: tabId, document: document)
        if let pending = jobs.first(where: { $0.value.target == target && $0.value.state.pending }) {
            return detailJSON(["ok": true, "requestId": pending.key, "documentId": document])
        }
        if jobs.count >= 64 {
            guard let oldest = jobs.filter({ !$0.value.state.pending })
                .min(by: { $0.value.expires < $1.value.expires }) else {
                return detailJSON(["ok": false, "error": "busy"])
            }
            jobs.removeValue(forKey: oldest.key)
        }
        let id = UUID().uuidString.lowercased()
        jobs[id] = Job(target: target, created: time, expires: time + 45, state: .queued)
        return detailJSON(["ok": true, "requestId": id, "documentId": document])
    }

    mutating func checkBrowser(for id: String, at time: Double) {
        guard var job = jobs[id] else { return }
        if case .failed = job.state { return }
        if usage(job.target.browser)?.ri_proc_start_abstime != job.target.start {
            job.state = .failed("disconnected")
            job.expires = time + 120
            jobs[id] = job
        }
    }

    mutating func commands(for client: Client) -> [[String: Any]] {
        guard (client.snapshot.detailVersion ?? 0) >= 1 else { return [] }
        let next = jobs.filter { entry in
            let target = entry.value.target
            guard case .queued = entry.value.state else { return false }
            return target.browser == client.snapshot.browserPID && target.start == client.browserStart &&
                target.profile == client.snapshot.profileId
        }.min { $0.value.created < $1.value.created }
        guard let (id, job) = next else { return [] }
        jobs[id]?.state = .sent
        return [["type": "analyze", "requestId": id, "tabId": job.target.tab, "documentId": job.target.document]]
    }

    mutating func accept(_ result: DetailResult, verifiedStart: UInt64, at time: Double) -> Data {
        let rejected = detailJSON(["ok": false, "error": "analysis_failed"])
        guard var job = jobs[result.requestId], case .sent = job.state else {
            return detailJSON(["ok": false, "error": "expired"])
        }
        guard job.target == DetailTarget(browser: result.browserPID, start: verifiedStart, profile: result.profileId,
                                         tab: result.tabId, document: result.documentId),
              result.browserStart == verifiedStart else { return rejected }
        switch result.status {
        case "complete":
            guard let data = result.data else { return rejected }
            job.state = .complete(data.values)
        case "error":
            guard let error = result.error, Self.errors.contains(error) else { return rejected }
            job.state = .failed(error)
        default: return rejected
        }
        job.expires = time + 120
        jobs[result.requestId] = job
        return ok
    }

    func read(_ id: String) -> Data {
        guard let job = jobs[id] else { return detailJSON(["ok": true, "status": "error", "error": "expired"]) }
        var output: [String: Any] = ["ok": true, "documentId": job.target.document]
        switch job.state {
        case .queued, .sent: output["status"] = "pending"
        case let .complete(data): output["status"] = "complete"; output["data"] = data
        case let .failed(error): output["status"] = "error"; output["error"] = error
        }
        return detailJSON(output)
    }
}

struct Monitor {
    private let settingsURL: URL
    private var clients: [String: Client] = [:]
    private var trends = Trends()
    private var scanner = Scanner()
    private var details = DetailQueue()
    private var lastSample = 0.0
    private var cached = Data("{\"updatedAt\":0,\"connected\":false,\"rows\":[],\"tabCount\":0}\n".utf8)

    init(settingsURL: URL) { self.settingsURL = settingsURL }

    mutating func tick(at time: Double) {
        if lastSample > 0 && (time < lastSample || time - lastSample > 12) {
            trends = Trends()
        }
        lastSample = time
        clients = clients.filter { time >= $0.value.received && time - $0.value.received < staleWindow }
        details.reconcile(clients, at: time)
        let live = Array(clients.values)
        let samples = live.isEmpty ? [:] : scanner.sample(live)
        let drafts = attribute(live, samples)
        let out = Response(updatedAt: Int64(time * 1000), connected: !samples.isEmpty,
            rows: trends.update(drafts, now: time, settings: AlertSettings.read(from: settingsURL)),
            tabCount: drafts.filter { ["page", "unknown", "discarded"].contains($0.row.kind) }.count)
        if var data = try? JSONEncoder().encode(out) {
            data.append(10)
            cached = data
        }
    }

    mutating func handle(_ input: Data) -> Data {
        struct Envelope: Decodable {
            let type: String
            let rowId: String?
            let requestId: String?
            let documentId: String?
        }
        let decoder = JSONDecoder()
        guard let request = try? decoder.decode(Envelope.self, from: input) else { return invalid }
        if request.type == "read" { return cached }
        let time = now()
        details.reconcile(clients, at: time)
        switch request.type {
        case "detail_request":
            guard let rowId = request.rowId, rowId.utf8.count <= 512 else {
                return detailJSON(["ok": false, "error": "tab_unavailable"])
            }
            return details.request(rowId: rowId, documentId: request.documentId, clients: clients, at: time) {
                usage($0)?.ri_proc_start_abstime
            }
        case "detail_read":
            guard let id = request.requestId, UUID(uuidString: id) != nil else {
                return detailJSON(["ok": true, "status": "error", "error": "expired"])
            }
            details.checkBrowser(for: id, at: time)
            return details.read(id)
        case "detail_result":
            guard let result = try? decoder.decode(DetailResult.self, from: input),
                  let start = usage(result.browserPID)?.ri_proc_start_abstime else {
                return detailJSON(["ok": false, "error": "analysis_failed"])
            }
            return details.accept(result, verifiedStart: start, at: time)
        default: break
        }
        guard request.type == "snapshot",
              let snapshot = try? decoder.decode(Snapshot.self, from: input),
              snapshot.browserPID > 1, snapshot.tabs.count <= 4096,
              (1...128).contains(snapshot.profileId.utf8.count),
              snapshot.profileId.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) ||
                  (48...57).contains($0) || $0 == 45 || $0 == 95 || $0 == 46 }),
              Set(snapshot.tabs.map(\.id)).count == snapshot.tabs.count,
              snapshot.tabs.allSatisfy({ $0.id >= 0 && $0.title.utf8.count <= 8192 &&
                  ($0.documentId?.utf8.count ?? 0) <= 256 && $0.rendererIds.count <= 4096 &&
                  $0.rendererIds.allSatisfy({ $0 >= 0 && $0 <= Int(Int32.max) }) }),
              browserApplication(snapshot.browserPID) != nil,
              let info = usage(snapshot.browserPID),
              snapshot.browserStart == nil || snapshot.browserStart == info.ri_proc_start_abstime else { return invalid }
        let key = "\(snapshot.browserPID)/\(snapshot.profileId)"
        guard clients[key] != nil || clients.count < 128 else { return invalid }
        if let previous = clients[key], (time < previous.received || time - previous.received >= staleWindow) {
            trends = Trends()
        }
        let first = clients.isEmpty
        let client = Client(snapshot: snapshot, browserStart: info.ri_proc_start_abstime, received: time)
        clients[key] = client
        if first { tick(at: time) }
        details.reconcile(clients, at: time)
        let commands = details.commands(for: client)
        return commands.isEmpty ? ok : detailJSON(["ok": true, "commands": commands])
    }
}

private struct ServiceError: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

private func check(_ success: Bool, _ operation: String) throws {
    if !success { throw ServiceError("\(operation): \(String(cString: strerror(errno)))") }
}

private func transmit(_ data: Data, to fd: Int32) {
    data.withUnsafeBytes { raw in
        guard let ptr = raw.baseAddress else { return }
        var sent = 0
        while sent < raw.count {
            let n = Darwin.write(fd, ptr.advanced(by: sent), raw.count - sent)
            if n > 0 { sent += n }
            else if n < 0 && errno == EINTR { continue }
            else { return }
        }
    }
}

private func receive(from fd: Int32) -> Data? {
    let until = ProcessInfo.processInfo.systemUptime + 2
    var bytes = [UInt8](repeating: 0, count: 16_384)
    var data = Data()
    while data.count < 4 * 1024 * 1024 {
        let remaining = until - ProcessInfo.processInfo.systemUptime
        guard remaining > 0 else { return nil }
        var wait = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        let ready = poll(&wait, 1, Int32(remaining * 1000))
        if ready < 0 && errno == EINTR { continue }
        guard ready > 0 else { return nil }
        let n = Darwin.read(fd, &bytes, bytes.count)
        if n < 0 && errno == EINTR { continue }
        guard n > 0 else { return nil }
        if let end = bytes[..<n].firstIndex(of: 10) {
            guard data.count + end <= 4 * 1024 * 1024 else { return nil }
            data.append(contentsOf: bytes[..<end])
            return data
        }
        data.append(contentsOf: bytes[..<n])
    }
    return nil
}

private func serve(_ path: String, customDirectory: Bool) throws {
    let expectedParent: pid_t?
    if let parent = ProcessInfo.processInfo.environment["TABMEMORY_PARENT_PID"] {
        guard let parsed = pid_t(parent), parsed > 1 else { throw ServiceError("Invalid collector parent PID.") }
        expectedParent = parsed
        if getppid() != parsed { return }
    } else {
        expectedParent = nil
    }
    let dir = URL(fileURLWithPath: path).deletingLastPathComponent().path
    _ = umask(0o077)
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true,
                                             attributes: [.posixPermissions: 0o700])
    var status = stat()
    try check(lstat(dir, &status) == 0, "cannot inspect socket directory")
    guard (status.st_mode & S_IFMT) == S_IFDIR && status.st_uid == getuid() else {
        throw ServiceError("Socket directory must be a directory owned by the current user.")
    }
    if customDirectory && (status.st_mode & 0o077) != 0 {
        throw ServiceError("Custom socket directories must already be private (mode 0700).")
    }
    try check(chmod(dir, 0o700) == 0, "cannot secure socket directory")
    let lock = open(path + ".lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
    try check(lock >= 0, "cannot open collector lock")
    defer { close(lock) }
    if flock(lock, LOCK_EX | LOCK_NB) != 0 {
        if errno == EWOULDBLOCK { return }
        throw ServiceError("Could not lock collector socket.")
    }
    if lstat(path, &status) == 0 {
        guard (status.st_mode & S_IFMT) == S_IFSOCK && status.st_uid == getuid() else {
            throw ServiceError("An unexpected file occupies the socket location.")
        }
        try check(unlink(path) == 0, "cannot remove expired socket")
    }
    var address = sockaddr_un()
    let capacity = MemoryLayout.size(ofValue: address.sun_path)
    let utf8 = Array(path.utf8)
    guard utf8.count < capacity else { throw ServiceError("Socket path is too long for macOS.") }
    withUnsafeMutableBytes(of: &address.sun_path) { raw in
        raw.copyBytes(from: utf8)
    }
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    try check(fd >= 0, "cannot create socket")
    defer { close(fd) }
    let bound = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    try check(bound == 0, "cannot bind socket")
    defer { unlink(path) }
    try check(chmod(path, 0o600) == 0 && listen(fd, 32) == 0, "cannot listen")
    signal(SIGPIPE, SIG_IGN)
    var monitor = Monitor(settingsURL: URL(fileURLWithPath: dir).appendingPathComponent("alert-settings.json"))
    var nextSample = 0.0
    var previousWall = now()
    while true {
        if let parent = expectedParent, getppid() != parent { return }
        let time = now()
        if time >= nextSample || time < previousWall {
            monitor.tick(at: time)
            nextSample = time + interval
        }
        previousWall = time
        var wait = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        let ready = poll(&wait, 1, Int32(max(0, min(interval, nextSample - time)) * 1000) + 1)
        if ready < 0 && errno == EINTR { continue }
        try check(ready >= 0, "listener poll error")
        if ready == 0 { continue }
        let peer = accept(fd, nil, nil)
        guard peer >= 0 else { continue }
        defer { close(peer) }
        var uid = uid_t.max
        var gid = gid_t.max
        guard getpeereid(peer, &uid, &gid) == 0 && uid == getuid() else { continue }
        var timeout = timeval(tv_sec: 1, tv_usec: 0)
        setsockopt(peer, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
        if let request = receive(from: peer) {
            transmit(monitor.handle(request), to: peer)
        }
    }
}

private func testDetails() throws {
    func require(_ value: Bool, _ message: String) throws {
        if !value { throw ServiceError("Detail self-test failed: " + message) }
    }
    func body(_ response: Data) throws -> [String: Any] {
        guard let object = try JSONSerialization.jsonObject(with: response) as? [String: Any]
        else { throw ServiceError("Expected a detail response.") }
        return object
    }
    func client(_ profile: String, _ document: String, version: Int? = 1, at time: Double = 0) -> Client {
        let tab = Tab(id: 7, title: "Fixture", discarded: false, documentId: document, rendererIds: [17], complete: true)
        let snapshot = Snapshot(browserPID: 11, profileId: profile, tabs: [tab], detailVersion: version)
        return Client(snapshot: snapshot, browserStart: 42, received: time)
    }
    var queue = DetailQueue()
    let row = "11/42/A/7"
    let a = client("A", "d1")
    let b = client("B", "d2")
    var clients = ["11/A": a, "11/B": b]
    func request(_ rowId: String, doc: String? = nil, at time: Double = 1) throws -> [String: Any] {
        try body(queue.request(rowId: rowId, documentId: doc, clients: clients, at: time) { _ in 42 })
    }
    let old = client("A", "d1", version: nil)
    clients["11/A"] = old
    try require(try request(row)["error"] as? String == "extension_outdated", "old extension rejected immediately")
    clients["11/A"] = a
    try require(try request("11/99/A/7")["ok"] as? Bool == false, "PID reuse")
    try require(try request(row, doc: "old")["error"] as? String == "document_changed", "stale UI")
    guard let id = try request(row)["requestId"] as? String else { throw ServiceError("Missing request ID.") }
    try require(try request(row)["requestId"] as? String == id, "duplicate pending request")
    try require(queue.commands(for: b).isEmpty && queue.commands(for: old).isEmpty, "profile and capability routing")
    let command = queue.commands(for: a).first
    try require(command?["requestId"] as? String == id && command?["tabId"] as? Int == 7 &&
                command?["documentId"] as? String == "d1" && queue.commands(for: a).isEmpty, "single dispatch")
    func result(_ id: String, profile: String = "A", metrics: [String: Any]) throws -> DetailResult {
        let object: [String: Any] = ["browserPID": 11, "browserStart": 42, "profileId": profile, "requestId": id,
            "tabId": 7, "documentId": "d1", "status": "complete", "data": metrics]
        return try JSONDecoder().decode(DetailResult.self, from: JSONSerialization.data(withJSONObject: object))
    }
    let resource: [String: Any] = ["type": "Image", "count": 2, "bytes": 100, "largestBytes": 100,
                                   "measuredCount": 1, "url": "must never be returned"]
    let metrics: [String: Any] = ["jsHeapUsedBytes": 123, "documents": 1, "nodes": NSNull(), "frameCount": 1,
                                  "resources": [resource], "resourcesTruncated": false]
    try require(try body(queue.accept(result(id, profile: "B", metrics: metrics), verifiedStart: 42, at: 2))["error"] as? String == "analysis_failed",
                "wrong profile result cannot consume request")
    try require(try body(queue.accept(result(id, metrics: metrics), verifiedStart: 43, at: 2))["error"] as? String == "analysis_failed",
                "wrong browser generation")
    try require((try? result(id, metrics: ["nodes": -1])) == nil &&
                (try? result(id, metrics: ["frameCount": 1.25])) == nil &&
                (try? result(id, metrics: ["resources": Array(repeating: resource, count: 8)])) == nil &&
                (try? result(id, metrics: ["url": "private"])) == nil, "reject malformed measurements")
    let reply = try result(id, metrics: metrics)
    try require(queue.accept(reply, verifiedStart: 42, at: 2) == ok, "accepted validated data")
    try require(try body(queue.accept(reply, verifiedStart: 42, at: 3))["error"] as? String == "expired", "replayed result")
    let read = try body(queue.read(id))
    let data = read["data"] as? [String: Any]
    try require(read["status"] as? String == "complete" && data?["jsHeapUsedBytes"] as? Int == 123 &&
                data?["nodes"] == nil && (data?["resources"] as? [[String: Any]])?.first?["url"] == nil,
                "only aggregate values returned")
    clients["11/A"] = client("A", "d3", at: 3)
    queue.reconcile(clients, at: 3)
    clients["11/A"] = a
    queue.reconcile(clients, at: 4)
    try require(try body(queue.read(id))["error"] as? String == "document_changed",
                "navigation invalidates previously completed results even after going back")
    guard let pending = try request(row)["requestId"] as? String else { throw ServiceError("Missing pending job.") }
    clients["11/A"] = client("A", "d1", at: 45)
    queue.reconcile(clients, at: 46)
    try require(try body(queue.read(pending))["error"] as? String == "timeout", "request timeout")
    queue.reconcile(clients, at: 167)
    try require(try body(queue.read(pending))["error"] as? String == "expired", "expired cache entry")
}

private func selfTest() throws {
    func expect(_ condition: Bool, _ message: String) throws {
        if !condition { throw ServiceError("Self-test failed: " + message) }
    }
    func tab(_ id: Int, _ ids: [Int], complete: Bool = true, discarded: Bool = false) -> Tab {
        Tab(id: id, title: "Tab \(id)", discarded: discarded, documentId: "d\(id)",
            rendererIds: ids, complete: complete)
    }
    let tabs = [tab(1, [1,2,2]), tab(2, [2]), tab(3, [3], complete: false), tab(4, [], discarded: true),
                tab(5, [4,99]), tab(6, [5,6])]
    let snap = Snapshot(browserPID: 31, profileId: "a", tabs: tabs)
    let client = Client(snapshot: snap, browserStart: 42, received: 0)
    let samples = (1...7).map {
        ProcessSample(pid: Int32($0 + 40), start: 100, bytes: Int64($0 * 10),
                      rendererID: $0, role: "未归属渲染进程")
    }
    let root = ProcessSample(pid: 31, start: 42, bytes: 60, rendererID: nil, role: "浏览器主进程")
    let drafts = attribute([client], [31: samples + [root]])
    func find(_ title: String) -> Row? { drafts.first { $0.row.title == title }?.row }
    try expect(find("Tab 1")?.bytes == 10, "exclusive + shared tab")
    try expect(find("Tab 2")?.kind == "page" && find("Tab 2")?.bytes == nil &&
        find("Tab 2")?.members == ["Tab 1"], "shared-only tab retains identity")
    try expect(find("Tab 3")?.kind == "unknown" && find("Tab 3")?.bytes == nil, "partial frame coverage")
    try expect(find("Tab 4")?.kind == "discarded", "discarded")
    try expect(find("Tab 5")?.kind == "unknown" && find("Tab 5")?.bytes == nil, "missing renderer mapping")
    try expect(find("Tab 6")?.bytes == 110, "multiple exclusive renderer processes")
    try expect(drafts.first { $0.row.kind == "shared" }?.row.bytes == 20, "shared counted once")
    try expect(drafts.compactMap { $0.row.bytes }.reduce(0,+) == 340, "all observed bytes counted exactly once")
    var trends = Trends()
    let firstRows = trends.update(drafts, now: 0)
    try expect(firstRows.allSatisfy { $0.bytes == nil ? $0.observedSeconds == nil : $0.observedSeconds == 0 },
               "only valid readings start observation")
    var row = Row(id: "x", title: "x", kind: "page", bytes: 0)
    var last = row
    for i in 0...180 {
        row.bytes = Int64(200_000_000 + i * 2_000_000)
        last = trends.update([Draft(row: row, signature: "doc1")], now: Double(i * 5))[0]
    }
    try expect(last.alert && last.delta == 360_000_000 && last.observedSeconds == 900, "sustained growth")
    let settingsFile = FileManager.default.temporaryDirectory.appendingPathComponent("tabmemory-\(UUID()).json")
    defer { try? FileManager.default.removeItem(at: settingsFile) }
    var liveTrends = trends
    for (n, example) in [(10_000, 1, false), (1, 1000, false), (1, 1, true)].enumerated() {
        let (mb, percent, expectedAlert) = example
        let data = try JSONSerialization.data(withJSONObject: ["growthMB": mb, "growthPercent": percent])
        try data.write(to: settingsFile, options: .atomic)
        let settings = AlertSettings.read(from: settingsFile)
        let updated = liveTrends.update([Draft(row: row, signature: "doc1")],
                                        now: Double(905 + n * 5), settings: settings)[0]
        try expect(settings == AlertSettings(growthMB: mb, growthPercent: percent) &&
                   updated.alert == expectedAlert && updated.delta != nil && updated.history.count > 1 &&
                   updated.observedSeconds == 905 + n * 5,
                   "changed thresholds use the existing 15-minute series")
    }
    try Data(#"{"growthMB":10001,"growthPercent":20}"#.utf8).write(to: settingsFile)
    try expect(AlertSettings.read(from: settingsFile) == .defaults, "invalid thresholds use defaults")
    last = trends.update([Draft(row: row, signature: "doc2")], now: 905)[0]
    try expect(last.delta == nil && !last.alert && last.history.count == 1 && last.observedSeconds == 0,
               "navigation/renderer reset")
    last = trends.update([Draft(row: row, signature: "doc2")], now: 1020)[0]
    try expect(last.delta == nil && last.history.count == 1 && last.observedSeconds == 0, "sleep/missing gap")
    last = trends.update([Draft(row: row, signature: "doc2")], now: 1027.75)[0]
    try expect(last.delta == nil && last.observedSeconds == 7, "warm-up uses actual elapsed sample time")
    for kind in ["page", "shared", "other"] {
        var testTrends = Trends()
        row.kind = kind
        for i in 0...180 {
            row.bytes = kind == "page" ? (i == 180 ? 650_000_000 : 230_000_000)
                                       : Int64(200_000_000 + i * 2_000_000)
            last = testTrends.update([Draft(row: row, signature: "unchanged")], now: Double(i * 5))[0]
        }
        try expect(last.alert == (kind == "shared"), "shared growth, single spike and other-process exclusions")
    }
    let previous = Client(snapshot: snap, browserStart: 32, received: 0)
    try expect(attribute([previous], [31: samples + [root]]).allSatisfy { $0.row.kind == "other" },
               "old browser PID generation cannot claim current renderers")
    try testDetails()
    print("Collector self-test passed.")
}

do {
    let args = Array(CommandLine.arguments.dropFirst())
    if args == ["--self-test"] { try selfTest() }
    else {
        guard args.isEmpty || args == ["--serve"] || (args.count == 3 && args[0] == "--serve" && args[1] == "--socket")
            else { throw ServiceError("Usage: collector [--serve [--socket PATH] | --self-test]") }
        let path = args.count == 3 ? args[2] : FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/TabMemory/monitor.sock").path
        try serve(path, customDirectory: args.count == 3)
    }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
