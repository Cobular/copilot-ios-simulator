import Darwin
import Foundation

private final class OutputBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var data = Data()

    func set(_ value: Data) {
        lock.lock()
        data = value
        lock.unlock()
    }

    func get() -> Data {
        lock.lock()
        defer { lock.unlock() }
        return data
    }
}

enum Shell {
    struct Result {
        let status: Int32
        let stdout: String
        let stderr: String
    }

    /// Runs a process to completion with a hard deadline. Both pipes are drained while the process
    /// runs, so large outputs cannot deadlock it, and a timeout escalates from SIGTERM to SIGKILL.
    static func run(_ executable: String, _ arguments: [String], timeoutSeconds: TimeInterval = 30) throws -> Result {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments

        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        process.standardOutput = stdoutPipe
        process.standardError = stderrPipe
        process.standardInput = FileHandle.nullDevice

        let stdoutBuffer = OutputBuffer()
        let stderrBuffer = OutputBuffer()
        let drained = DispatchGroup()
        for (pipe, buffer) in [(stdoutPipe, stdoutBuffer), (stderrPipe, stderrBuffer)] {
            drained.enter()
            let handle = pipe.fileHandleForReading
            DispatchQueue.global(qos: .utility).async {
                buffer.set(handle.readDataToEndOfFile())
                drained.leave()
            }
        }

        try process.run()
        let exited = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .utility).async {
            process.waitUntilExit()
            exited.signal()
        }

        if exited.wait(timeout: .now() + timeoutSeconds) == .timedOut {
            process.terminate()
            if exited.wait(timeout: .now() + 3) == .timedOut {
                kill(process.processIdentifier, SIGKILL)
                _ = exited.wait(timeout: .now() + 3)
            }
            throw BridgeError(
                code: "process_timeout",
                message: "\(executable) \(arguments.joined(separator: " ")) timed out after \(Int(timeoutSeconds))s."
            )
        }
        _ = drained.wait(timeout: .now() + 5)

        return Result(
            status: process.terminationStatus,
            stdout: String(data: stdoutBuffer.get(), encoding: .utf8) ?? "",
            stderr: String(data: stderrBuffer.get(), encoding: .utf8) ?? ""
        )
    }

    static func capture(_ executable: String, _ arguments: [String], timeoutSeconds: TimeInterval = 30) throws -> String {
        let result = try run(executable, arguments, timeoutSeconds: timeoutSeconds)
        guard result.status == 0 else {
            let error = result.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            throw BridgeError(code: "process_failed", message: error.isEmpty ? result.stdout : error)
        }
        return result.stdout
    }
}
