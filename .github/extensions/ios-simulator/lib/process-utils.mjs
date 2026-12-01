import { execFileSync, spawn } from "node:child_process";
import { AppError } from "./errors.mjs";

const DEFAULT_KILL_GRACE_MS = 3_000;
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

export function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * True when a process with this pid exists. EPERM means it exists but belongs to someone else.
 */
export function isPidAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error?.code === "EPERM";
    }
}

/**
 * Process start time as printed by `ps -o lstart=`. Combined with the pid it identifies one
 * process incarnation, so a recycled pid is never mistaken for the process we recorded.
 */
export function processStartTime(pid) {
    if (!isPidAlive(pid)) {
        return null;
    }
    try {
        const output = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
            encoding: "utf8",
            timeout: 5_000,
            stdio: ["ignore", "pipe", "ignore"],
        });
        const value = output.trim().replace(/\s+/g, " ");
        return value.length > 0 ? value : null;
    } catch {
        return null;
    }
}

export function isSameProcess(pid, startTime) {
    if (!isPidAlive(pid)) {
        return false;
    }
    if (!startTime) {
        return true;
    }
    return processStartTime(pid) === startTime;
}

/**
 * Sends a signal to a process group when the target leads one, otherwise to the single process.
 */
export function signalProcess(pid, signal, { group = false } = {}) {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        return false;
    }
    if (group) {
        try {
            process.kill(-pid, signal);
            return true;
        } catch {
            // Fall through to the single process; it may not lead a group.
        }
    }
    try {
        process.kill(pid, signal);
        return true;
    } catch {
        return false;
    }
}

export async function waitForPidExit(pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!isPidAlive(pid)) {
            return true;
        }
        await sleep(100);
    }
    return !isPidAlive(pid);
}

/**
 * Stops a process we started (verified by start time): `signal` first, SIGKILL after `graceMs`.
 */
export async function terminateProcess(pid, { startTime = null, signal = "SIGTERM", graceMs = DEFAULT_KILL_GRACE_MS, group = false } = {}) {
    if (!isSameProcess(pid, startTime)) {
        return { pid, stopped: true, alreadyGone: true };
    }
    signalProcess(pid, signal, { group });
    if (await waitForPidExit(pid, graceMs)) {
        return { pid, stopped: true, signal };
    }
    if (startTime && processStartTime(pid) !== startTime) {
        return { pid, stopped: true, signal };
    }
    signalProcess(pid, "SIGKILL", { group });
    const gone = await waitForPidExit(pid, 2_000);
    return { pid, stopped: gone, signal: "SIGKILL" };
}

/**
 * Runs a command to completion with a hard deadline. The child leads its own process group so a
 * timeout can stop everything it spawned (xcrun, simctl, swift-frontend, ...). Output is drained
 * while the child runs, so large outputs can never deadlock on a full pipe.
 */
export function runCommand(command, args, options = {}) {
    const {
        timeoutMs = 60_000,
        killGraceMs = DEFAULT_KILL_GRACE_MS,
        cwd,
        env,
        input,
        allowFailure = false,
        errorCode = "command_failed",
        maxCaptureBytes = MAX_CAPTURE_BYTES,
        encoding = "utf8",
    } = options;

    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(command, args, {
                cwd,
                env,
                detached: true,
                stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
            });
        } catch (error) {
            reject(new AppError("spawn_failed", `${command}: ${error.message}`, 500));
            return;
        }

        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let timedOut = false;
        let settled = false;
        let killTimer = null;

        child.stdout.on("data", (chunk) => {
            if (stdoutBytes < maxCaptureBytes) {
                stdoutChunks.push(chunk);
                stdoutBytes += chunk.length;
            }
        });
        child.stderr.on("data", (chunk) => {
            if (stderrBytes < 1024 * 1024) {
                stderrChunks.push(chunk);
                stderrBytes += chunk.length;
            }
        });

        const timer = setTimeout(() => {
            timedOut = true;
            signalProcess(child.pid, "SIGTERM", { group: true });
            killTimer = setTimeout(() => signalProcess(child.pid, "SIGKILL", { group: true }), killGraceMs);
        }, timeoutMs);

        if (input !== undefined) {
            child.stdin.on("error", () => {});
            child.stdin.end(input);
        }

        child.on("error", (error) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            clearTimeout(killTimer);
            reject(new AppError("spawn_failed", `${command}: ${error.message}`, 500));
        });

        child.on("close", (code, signal) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            clearTimeout(killTimer);
            const stdoutBuffer = Buffer.concat(stdoutChunks);
            const stdout = encoding === "buffer" ? stdoutBuffer : stdoutBuffer.toString(encoding);
            const stderr = Buffer.concat(stderrChunks).toString("utf8");
            const result = { code, signal, stdout, stderr, timedOut, pid: child.pid };
            if (timedOut) {
                reject(
                    new AppError(
                        "command_timeout",
                        `${[command, ...args].join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s and was stopped.`,
                        504,
                        result,
                    ),
                );
                return;
            }
            if (code !== 0 && !allowFailure) {
                const message = stderr.trim() || (typeof stdout === "string" ? stdout.trim() : "") || `${command} exited with ${signal ?? code}`;
                reject(new AppError(errorCode, message, 500, result));
                return;
            }
            resolve(result);
        });
    });
}

/**
 * Parses `ps -axww -o pid=,ppid=,lstart=,command=` into rows. lstart is always five fields.
 */
export function parsePsOutput(output) {
    const rows = [];
    for (const line of output.split("\n")) {
        const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/);
        if (match) {
            rows.push({
                pid: Number(match[1]),
                ppid: Number(match[2]),
                startTime: match[3].replace(/\s+/g, " "),
                command: match[4],
            });
        }
    }
    return rows;
}

export async function listProcesses() {
    const { stdout } = await runCommand("/bin/ps", ["-axww", "-o", "pid=,ppid=,lstart=,command="], {
        timeoutMs: 30_000,
    });
    return parsePsOutput(stdout);
}

/**
 * Each booted simulator runs under its own `launchd_sim` whose bootstrap plist lives in the
 * device's data directory, so the UDID in its arguments identifies the device's boot instance.
 */
export function findLaunchdSim(rows, udid) {
    const needle = `/DEVICES/${udid.toUpperCase()}/`;
    return rows.find((row) => /(^|\/)launchd_sim(\s|$)/.test(row.command) && row.command.toUpperCase().includes(needle)) ?? null;
}
