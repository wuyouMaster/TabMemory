import Darwin
import Foundation

// Chrome starts one host per native messaging port. Scope renderer IDs to the
// ancestor browser, since different running Chrome instances can reuse them.
func chromeAncestor() -> pid_t? {
    var pid = getppid()
    let names = ["Google Chrome", "Google Chrome Beta", "Google Chrome Dev",
                 "Google Chrome Canary", "Google Chrome for Testing", "Chromium"]
    while pid > 1 {
        var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
        if proc_pidpath(pid, &path, UInt32(path.count)) > 0 {
            let executable = String(cString: path)
            let cloned = executable.contains(".code_sign_clone/")
            if names.contains(where: { executable.hasSuffix(".app/Contents/MacOS/" + $0) ||
                (cloned && executable.hasSuffix(".app.bundle/Contents/MacOS/" + $0)) }) {
                return pid
            }
        }
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout.size(ofValue: info))
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { break }
        let parent = pid_t(info.pbi_ppid)
        guard parent != pid else { break }
        pid = parent
    }
    return nil
}

func readExactly(_ count: Int) -> Data? {
    var data = Data(count: count)
    let complete = data.withUnsafeMutableBytes { buffer in
        var offset = 0
        while offset < count {
            let n = Darwin.read(STDIN_FILENO, buffer.baseAddress!.advanced(by: offset), count - offset)
            if n < 0 && errno == EINTR { continue }
            guard n > 0 else { return false }
            offset += n
        }
        return true
    }
    return complete ? data : nil
}

@discardableResult
func writeAll(_ fd: Int32, _ data: Data) -> Bool {
    data.withUnsafeBytes { buffer in
        var offset = 0
        while offset < buffer.count {
            let n = Darwin.write(fd, buffer.baseAddress!.advanced(by: offset), buffer.count - offset)
            if n < 0 && errno == EINTR { continue }
            guard n > 0 else { return false }
            offset += n
        }
        return true
    }
}

func deliver(_ data: Data, to socketPath: String) -> [String: Any]? {
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    let path = socketPath.utf8CString
    guard path.count <= MemoryLayout.size(ofValue: address.sun_path) else { return nil }
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.map(UInt8.init(bitPattern:))) }
    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    defer { Darwin.close(fd) }
    var timeout = timeval(tv_sec: 1, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout.size(ofValue: timeout)))
    let length = socklen_t(address.sun_len)
    let result = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, length) }
    }
    guard result == 0, writeAll(fd, data) else { return nil }
    shutdown(fd, SHUT_WR)
    var response = Data()
    var chunk = [UInt8](repeating: 0, count: 256)
    while response.count < 16 * 1024 {
        let n = Darwin.read(fd, &chunk, chunk.count)
        if n < 0 && errno == EINTR { continue }
        guard n > 0 else { return nil }
        response.append(contentsOf: chunk.prefix(n))
        if response.last == 0x0a {
            return try? JSONSerialization.jsonObject(with: response) as? [String: Any]
        }
    }
    return nil
}

func runBridge() {
    guard let browserPID = chromeAncestor() else { return }
    var browserInfo = rusage_info_v0()
    let usageResult = withUnsafeMutablePointer(to: &browserInfo) {
        proc_pid_rusage(browserPID, RUSAGE_INFO_V0, UnsafeMutableRawPointer($0).assumingMemoryBound(to: rusage_info_t?.self))
    }
    guard usageResult == 0, browserInfo.ri_proc_start_abstime > 0 else { return }
    let socketPath = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/TabMemory/monitor.sock").path
    let maximumMessage = 4 * 1024 * 1024
    while let header = readExactly(MemoryLayout<UInt32>.size) {
        let count = Int(header.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) })
        guard count > 0, count <= maximumMessage, let message = readExactly(count) else { return }
        let reply: [String: Any]? = autoreleasepool {
            guard var packet = try? JSONSerialization.jsonObject(with: message) as? [String: Any],
                  let profile = packet["profileId"] as? String, UUID(uuidString: profile) != nil,
                  let type = packet["type"] as? String,
                  type == "detail_result" || (type == "snapshot" && packet["tabs"] is [[String: Any]])
            else { return nil }
            packet["browserPID"] = Int(browserPID)
            packet["browserStart"] = browserInfo.ri_proc_start_abstime
            guard var json = try? JSONSerialization.data(withJSONObject: packet) else { return nil }
            json.append(0x0a)
            return deliver(json, to: socketPath)
        }
        var payload: [String: Any] = ["type": "status", "delivered": reply?["ok"] as? Bool == true]
        if let commands = reply?["commands"] as? [[String: Any]], !commands.isEmpty {
            payload["commands"] = commands
        }
        guard let status = try? JSONSerialization.data(withJSONObject: payload) else { return }
        var length = UInt32(status.count)
        let prefix = withUnsafeBytes(of: &length) { Data($0) }
        if !writeAll(STDOUT_FILENO, prefix) || !writeAll(STDOUT_FILENO, status) { return }
    }
}

signal(SIGPIPE, SIG_IGN)
runBridge()
