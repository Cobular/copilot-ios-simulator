import Darwin
import Foundation

/// Identity checks shared with the JavaScript side: a process is the one we recorded only when
/// its pid is alive and `ps -o lstart=` still reports the recorded start time.
enum ProcessProbe {
    struct Row {
        let pid: Int32
        let startTime: String
        let command: String
    }

    /// Exits once this process is reparented, meaning the process that started it is gone.
    static func exitWhenOrphaned() {
        let parent = getppid()
        Thread.detachNewThread {
            while true {
                sleep(1)
                if getppid() != parent {
                    exit(0)
                }
            }
        }
    }

    static func isAlive(_ pid: Int32) -> Bool {
        guard pid > 0 else { return false }
        if kill(pid, 0) == 0 { return true }
        return errno == EPERM
    }

    static func collapse(_ text: String) -> String {
        text.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }).joined(separator: " ")
    }

    static func startTime(_ pid: Int32) -> String? {
        guard isAlive(pid),
              let output = try? Shell.capture("/bin/ps", ["-o", "lstart=", "-p", String(pid)], timeoutSeconds: 5)
        else { return nil }
        let value = collapse(output)
        return value.isEmpty ? nil : value
    }

    static func isSameProcess(_ pid: Int32, _ startTime: String?) -> Bool {
        guard isAlive(pid) else { return false }
        guard let startTime else { return true }
        return Self.startTime(pid) == startTime
    }

    static func rows() -> [Row] {
        guard let output = try? Shell.capture("/bin/ps", ["-axww", "-o", "pid=,ppid=,lstart=,command="], timeoutSeconds: 10),
              let regex = try? NSRegularExpression(pattern: #"^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$"#)
        else { return [] }
        var rows: [Row] = []
        for line in output.split(separator: "\n") {
            let text = String(line)
            let range = NSRange(text.startIndex..., in: text)
            guard let match = regex.firstMatch(in: text, range: range),
                  let pidRange = Range(match.range(at: 1), in: text),
                  let startRange = Range(match.range(at: 3), in: text),
                  let commandRange = Range(match.range(at: 4), in: text),
                  let pid = Int32(text[pidRange])
            else { continue }
            rows.append(Row(pid: pid, startTime: collapse(String(text[startRange])), command: String(text[commandRange])))
        }
        return rows
    }

    static func launchdSim(udid: String) -> Row? {
        let needle = "/DEVICES/\(udid.uppercased())/"
        return rows().first { row in
            let isLaunchd = row.command.hasPrefix("launchd_sim ") || row.command.contains("/launchd_sim ")
            return isLaunchd && row.command.uppercased().contains(needle)
        }
    }

    static func terminate(pid: Int32, startTime: String?, signal: Int32, group: Bool, graceSeconds: Double) {
        guard isSameProcess(pid, startTime) else { return }
        _ = group ? kill(-pid, signal) : kill(pid, signal)
        if group { _ = kill(pid, signal) }
        let deadline = Date().addingTimeInterval(graceSeconds)
        while Date() < deadline {
            if !isAlive(pid) { return }
            usleep(100_000)
        }
        guard isSameProcess(pid, startTime) else { return }
        if group { _ = kill(-pid, SIGKILL) }
        _ = kill(pid, SIGKILL)
    }
}

/// The ledger shared with the extension (lib/ownership-ledger.mjs): same file, same directory lock.
final class LedgerStore {
    let dir: String
    let file: String
    let lockDir: String

    init(dir: String) {
        self.dir = dir
        file = (dir as NSString).appendingPathComponent("ledger.json")
        lockDir = (dir as NSString).appendingPathComponent("ledger.lock")
    }

    func read() -> [String: Any] {
        guard let data = FileManager.default.contents(atPath: file),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (object["version"] as? Int) == 1
        else {
            return ["version": 1, "owners": [String: Any](), "devices": [String: Any](), "children": [String: Any]()]
        }
        return object
    }

    private func serialize(_ ledger: [String: Any]) -> Data {
        (try? JSONSerialization.data(withJSONObject: ledger, options: [.prettyPrinted, .sortedKeys])) ?? Data()
    }

    private func write(_ ledger: [String: Any]) throws {
        let temp = "\(file).\(getpid()).\(Int(Date().timeIntervalSince1970 * 1000)).tmp"
        var data = serialize(ledger)
        data.append(0x0a)
        try data.write(to: URL(fileURLWithPath: temp))
        guard rename(temp, file) == 0 else {
            throw BridgeError(code: "ledger_write_failed", message: "Could not replace \(file).")
        }
    }

    private var heldToken: String?

    private func ownerToken(in directory: String) -> String? {
        let ownerFile = (directory as NSString).appendingPathComponent("owner")
        guard let text = try? String(contentsOfFile: ownerFile, encoding: .utf8) else { return nil }
        let token = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return token.isEmpty ? nil : token
    }

    /// Mirrors OwnershipLedger.staleLockToken: .some(token) for a lock whose holder is dead.
    private func staleLockToken() -> String?? {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: lockDir),
              let modified = attributes[.modificationDate] as? Date
        else { return nil }
        let token = ownerToken(in: lockDir)
        if Date().timeIntervalSince(modified) > 30 { return .some(token) }
        guard let token, let holder = Int32(token.split(separator: ":").first ?? "") else { return nil }
        return ProcessProbe.isAlive(holder) ? nil : .some(token)
    }

    /// Mirrors OwnershipLedger.breakStaleLock: move the lock aside atomically and only delete it if
    /// it is still the one found stale.
    private func breakStaleLock(_ staleToken: String?) {
        let tombstone = "\(lockDir).broken-\(getpid())-\(UUID().uuidString)"
        guard rename(lockDir, tombstone) == 0 else { return }
        if ownerToken(in: tombstone) == staleToken {
            try? FileManager.default.removeItem(atPath: tombstone)
        } else if rename(tombstone, lockDir) != 0 {
            try? FileManager.default.removeItem(atPath: tombstone)
        }
    }

    private func acquire(timeoutSeconds: Double) throws {
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while true {
            if mkdir(lockDir, 0o755) == 0 {
                let token = "\(getpid()):\(UUID().uuidString.lowercased())"
                try? "\(token)\n".write(toFile: (lockDir as NSString).appendingPathComponent("owner"), atomically: false, encoding: .utf8)
                heldToken = token
                return
            }
            guard errno == EEXIST else {
                throw BridgeError(code: "ledger_lock_failed", message: "Could not create \(lockDir): errno \(errno).")
            }
            if let stale = staleLockToken() {
                breakStaleLock(stale)
                continue
            }
            if Date() > deadline {
                throw BridgeError(code: "ledger_locked", message: "Timed out waiting for \(lockDir).")
            }
            usleep(UInt32.random(in: 25_000...75_000))
        }
    }

    private func release() {
        if let heldToken, ownerToken(in: lockDir) == heldToken {
            try? FileManager.default.removeItem(atPath: lockDir)
        }
        heldToken = nil
    }

    func update<T>(_ body: (inout [String: Any]) throws -> T) throws -> T {
        try acquire(timeoutSeconds: 15)
        defer { release() }
        var ledger = read()
        let before = serialize(ledger)
        let result = try body(&ledger)
        if serialize(ledger) != before {
            try write(ledger)
        }
        return result
    }
}

/// Detached per-extension-process watchdog. It waits for its owner (an extension process) to die,
/// waits a grace period so a reloaded extension in the same session can take over, and then does
/// what the owner can no longer do: stop its helper processes and shut down the simulators the
/// extension booted that no live session still holds.
enum Watchdog {
    struct ShutdownTarget {
        let udid: String
        let identityPid: Int32?
        let identityStart: String?
    }

    static func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

    static func log(_ stateDir: String, _ message: String) {
        let path = (stateDir as NSString).appendingPathComponent("watchdog.log")
        if let size = (try? FileManager.default.attributesOfItem(atPath: path))?[.size] as? Int, size > 256 * 1024 {
            try? FileManager.default.removeItem(atPath: path)
        }
        let line = "\(ISO8601DateFormatter().string(from: Date())) [\(getpid())] \(message)\n"
        if let handle = FileHandle(forWritingAtPath: path) {
            handle.seekToEndOfFile()
            handle.write(Data(line.utf8))
            try? handle.close()
        } else {
            try? line.write(toFile: path, atomically: false, encoding: .utf8)
        }
    }

    static func number(_ value: Any?) -> Double { (value as? NSNumber)?.doubleValue ?? 0 }

    static func liveOwners(_ owners: [String: Any], excluding: String? = nil) -> Set<String> {
        var live = Set<String>()
        for (id, value) in owners where id != excluding {
            guard let entry = value as? [String: Any], let pid = (entry["pid"] as? NSNumber)?.int32Value else { continue }
            if ProcessProbe.isSameProcess(pid, entry["startTime"] as? String) { live.insert(id) }
        }
        return live
    }

    /// Mirrors ownerEndKind in lib/ownership-ledger.mjs.
    static func endKind(_ owner: [String: Any]?) -> String {
        if (owner?["endReason"] as? String) == "session-shutdown" { return "session-ended" }
        if let hostPid = (owner?["hostPid"] as? NSNumber)?.int32Value, hostPid > 0,
           !ProcessProbe.isSameProcess(hostPid, owner?["hostStartTime"] as? String) {
            return "host-exited"
        }
        return "extension-exited"
    }

    static func run(stateDir: String, ownerId: String, ownerPid: Int32, ownerStart: String?, crashGraceSeconds: Double, idleSeconds: Double) -> Never {
        signal(SIGHUP, SIG_IGN)
        signal(SIGPIPE, SIG_IGN)
        let store = LedgerStore(dir: stateDir)
        log(stateDir, "watching owner \(ownerId.prefix(8)) pid \(ownerPid)")

        var lastIdentityCheck = Date()
        var lastLedgerCheck = Date()
        while true {
            sleep(1)
            if !ProcessProbe.isAlive(ownerPid) { break }
            if Date().timeIntervalSince(lastIdentityCheck) >= 15 {
                lastIdentityCheck = Date()
                if let ownerStart, ProcessProbe.startTime(ownerPid) != ownerStart { break }
            }
            if Date().timeIntervalSince(lastLedgerCheck) >= 30 {
                lastLedgerCheck = Date()
                let owners = store.read()["owners"] as? [String: Any] ?? [:]
                if owners[ownerId] == nil {
                    log(stateDir, "owner \(ownerId.prefix(8)) no longer registered; exiting")
                    exit(0)
                }
            }
        }

        // The app may still be shutting down when the extension dies, so the end kind (and with
        // it the grace period) is re-evaluated until the grace for the current kind has passed.
        let owner = (store.read()["owners"] as? [String: Any])?[ownerId] as? [String: Any]
        let diedAt = Date()
        var kind = endKind(owner)
        log(stateDir, "owner \(ownerId.prefix(8)) exited (\(kind))")
        while true {
            let grace: Double = kind == "session-ended" ? 5 : kind == "host-exited" ? 15 : crashGraceSeconds
            if Date().timeIntervalSince(diedAt) >= grace { break }
            sleep(1)
            let current = (store.read()["owners"] as? [String: Any])?[ownerId] as? [String: Any]
            if current == nil {
                log(stateDir, "owner \(ownerId.prefix(8)) was reaped by an extension; exiting")
                exit(0)
            }
            kind = endKind(current)
        }
        let hostPid = (owner?["hostPid"] as? NSNumber)?.int32Value
        let hostStart = owner?["hostStartTime"] as? String
        var watched = reap(store: store, stateDir: stateDir, ownerId: ownerId, kind: kind)

        // Devices the owner was responsible for stay up until they have been unused for the idle
        // timeout, unless something released them outright, so a session that comes back soon
        // finds its simulator still running. If the app quits meanwhile, they are released.
        while !watched.isEmpty {
            let hostGone = kind == "extension-exited" && hostPid.map { !ProcessProbe.isSameProcess($0, hostStart) } == true
            let due = selectDue(store: store, watched: &watched, idleMs: idleSeconds * 1000, hostGone: hostGone)
            for target in due {
                finishShutdown(store: store, udid: target.udid, stopped: shutdown(target, stateDir: stateDir))
            }
            if !watched.isEmpty { sleep(5) }
        }
        log(stateDir, "done")
        exit(0)
    }

    /// Removes the dead owner from the ledger, hands its claims to a live extension in the same
    /// Copilot session if there is one, stops its helper processes, and returns the devices it
    /// was responsible for that now have nobody responsible.
    static func reap(store: LedgerStore, stateDir: String, ownerId: String, kind: String) -> Set<String> {
        var children: [[String: Any]] = []
        var watched = Set<String>()
        do {
            try store.update { ledger in
                var owners = ledger["owners"] as? [String: Any] ?? [:]
                guard let dead = owners[ownerId] as? [String: Any] else { return }
                let live = liveOwners(owners, excluding: ownerId)
                let sessionId = dead["sessionId"] as? String
                let successor = sessionId == nil ? nil : live.first { id in
                    ((owners[id] as? [String: Any])?["sessionId"] as? String) == sessionId
                }

                var childEntries = ledger["children"] as? [String: Any] ?? [:]
                for (key, value) in childEntries {
                    guard let child = value as? [String: Any], (child["ownerId"] as? String) == ownerId else { continue }
                    children.append(child)
                    childEntries.removeValue(forKey: key)
                }
                ledger["children"] = childEntries

                var devices = ledger["devices"] as? [String: Any] ?? [:]
                for (udid, value) in devices {
                    guard var device = value as? [String: Any] else { continue }
                    var claims = device["claims"] as? [String: Any] ?? [:]
                    let hadClaim = claims[ownerId] != nil
                    if let claim = claims[ownerId] as? [String: Any] {
                        device["lastActivityAt"] = max(number(device["lastActivityAt"]), number(claim["lastActivityAt"]))
                        if let successor {
                            var target = claims[successor] as? [String: Any] ?? ["canvases": 0, "agent": false, "lastActivityAt": 0]
                            target["agent"] = ((target["agent"] as? Bool) ?? false) || ((claim["agent"] as? Bool) ?? false)
                            target["lastActivityAt"] = max(number(target["lastActivityAt"]), number(claim["lastActivityAt"]))
                            claims[successor] = target
                        }
                        claims.removeValue(forKey: ownerId)
                    }
                    device["claims"] = claims
                    let wasResponsible = (device["responsibleOwnerId"] as? String) == ownerId
                    if wasResponsible {
                        device["responsibleOwnerId"] = successor ?? NSNull()
                        if successor == nil, (device["bootedByExtension"] as? Bool) == true, kind != "extension-exited" {
                            device["releaseNow"] = kind
                        }
                    }
                    let responsibleNow = device["responsibleOwnerId"] as? String
                    if (device["bootedByExtension"] as? Bool) == true, wasResponsible || hadClaim,
                       responsibleNow.map({ live.contains($0) }) != true {
                        watched.insert(udid)
                    }
                    devices[udid] = device
                }
                ledger["devices"] = devices
                owners.removeValue(forKey: ownerId)
                ledger["owners"] = owners
                log(stateDir, "reaped owner \(ownerId.prefix(8)); successor=\(successor?.prefix(8) ?? "none"); children=\(children.count); watching \(watched.sorted())")
            }
        } catch {
            log(stateDir, "reap failed: \((error as? BridgeError)?.message ?? String(describing: error))")
            return []
        }

        for child in children {
            guard let pid = (child["pid"] as? NSNumber)?.int32Value else { continue }
            let signalNumber: Int32 = (child["signal"] as? String) == "SIGINT" ? SIGINT : SIGTERM
            let grace = (child["kind"] as? String) == "recorder" ? 10.0 : 3.0
            ProcessProbe.terminate(pid: pid, startTime: child["startTime"] as? String, signal: signalNumber, group: (child["group"] as? Bool) ?? false, graceSeconds: grace)
        }
        return watched
    }

    /// Mirrors selectDevicesToShutdown in lib/ownership-ledger.mjs for the watched devices.
    /// Mirrors reapingIsStale in lib/ownership-ledger.mjs.
    static func reapingIsStale(_ device: [String: Any], now: Double, live: Set<String>) -> Bool {
        guard (device["bootState"] as? String) == "reaping" else { return false }
        if now - number(device["reapingSince"]) > 180_000 { return true }
        guard let reaper = device["reapingBy"] as? String else { return false }
        if reaper.hasPrefix("watchdog-"), let pid = Int32(reaper.dropFirst("watchdog-".count)) {
            return pid != getpid() && !ProcessProbe.isAlive(pid)
        }
        return !live.contains(reaper)
    }

    static func selectDue(store: LedgerStore, watched: inout Set<String>, idleMs: Double, hostGone: Bool) -> [ShutdownTarget] {
        var due: [ShutdownTarget] = []
        var remaining = watched
        let reaperId = "watchdog-\(getpid())"
        do {
            try store.update { ledger in
                let owners = ledger["owners"] as? [String: Any] ?? [:]
                let live = liveOwners(owners)
                var devices = ledger["devices"] as? [String: Any] ?? [:]
                let now = nowMs()
                for udid in watched {
                    guard var device = devices[udid] as? [String: Any], (device["bootedByExtension"] as? Bool) == true else {
                        remaining.remove(udid)
                        continue
                    }
                    let claims = device["claims"] as? [String: Any] ?? [:]
                    let responsible = device["responsibleOwnerId"] as? String
                    let state = device["bootState"] as? String
                    if claims.keys.contains(where: { live.contains($0) }) || responsible.map({ live.contains($0) }) == true
                        || (state == "reaping" && !reapingIsStale(device, now: now, live: live)) {
                        // A live extension holds it now, or is already shutting it down.
                        remaining.remove(udid)
                        continue
                    }
                    var lastActivity = max(number(device["lastActivityAt"]), number(device["bootedAt"]))
                    for case let claim as [String: Any] in claims.values {
                        lastActivity = max(lastActivity, number(claim["lastActivityAt"]))
                    }
                    if hostGone, !(device["releaseNow"] is String) {
                        device["releaseNow"] = "host-exited"
                    }
                    guard device["releaseNow"] is String || now - lastActivity >= idleMs else {
                        devices[udid] = device
                        continue
                    }
                    device["bootState"] = "reaping"
                    device["reapingBy"] = reaperId
                    device["reapingSince"] = now
                    devices[udid] = device
                    remaining.remove(udid)
                    let identity = device["identity"] as? [String: Any]
                    due.append(ShutdownTarget(
                        udid: udid,
                        identityPid: (identity?["pid"] as? NSNumber)?.int32Value,
                        identityStart: identity?["startTime"] as? String
                    ))
                }
                ledger["devices"] = devices
            }
        } catch {
            return []
        }
        watched = remaining
        return due
    }

    static func finishShutdown(store: LedgerStore, udid: String, stopped: Bool) {
        _ = try? store.update { ledger in
            var devices = ledger["devices"] as? [String: Any] ?? [:]
            guard var device = devices[udid] as? [String: Any], (device["bootState"] as? String) == "reaping" else { return }
            if !stopped {
                device["bootState"] = "booted"
                devices[udid] = device
            } else if (device["claims"] as? [String: Any] ?? [:]).isEmpty {
                devices.removeValue(forKey: udid)
            } else {
                device["bootedByExtension"] = false
                device["bootState"] = NSNull()
                device["identity"] = NSNull()
                device["releaseNow"] = NSNull()
                devices[udid] = device
            }
            ledger["devices"] = devices
        }
    }

    static func deviceState(_ udid: String) -> String? {
        guard let output = try? Shell.capture("/usr/bin/xcrun", ["simctl", "list", "devices", "--json"], timeoutSeconds: 30),
              let data = output.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let runtimes = object["devices"] as? [String: Any]
        else { return nil }
        for case let devices as [[String: Any]] in runtimes.values {
            if let device = devices.first(where: { ($0["udid"] as? String) == udid }) {
                return device["state"] as? String
            }
        }
        return nil
    }

    static func shutdown(_ target: ShutdownTarget, stateDir: String) -> Bool {
        let launchd = ProcessProbe.launchdSim(udid: target.udid)
        if let identityPid = target.identityPid, let launchd,
           launchd.pid != identityPid || launchd.startTime != target.identityStart {
            log(stateDir, "\(target.udid) was rebooted by someone else; leaving it running")
            return true
        }
        if let result = try? Shell.run("/usr/bin/xcrun", ["simctl", "shutdown", target.udid], timeoutSeconds: 60),
           result.status == 0 || result.stderr.contains("current state: Shutdown") {
            log(stateDir, "shut down \(target.udid)")
            return true
        }
        if let launchd, target.identityPid == nil || launchd.pid == target.identityPid {
            log(stateDir, "simctl shutdown failed for \(target.udid); stopping launchd_sim \(launchd.pid)")
            ProcessProbe.terminate(pid: launchd.pid, startTime: launchd.startTime, signal: SIGTERM, group: false, graceSeconds: 5)
        }
        for _ in 0..<20 {
            let state = deviceState(target.udid)
            if state == nil || state == "Shutdown" {
                log(stateDir, "shut down \(target.udid) after escalation")
                return true
            }
            usleep(500_000)
        }
        log(stateDir, "could not shut down \(target.udid)")
        return false
    }
}
