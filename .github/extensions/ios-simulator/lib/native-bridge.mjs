import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError } from "./errors.mjs";
import { runCommand, signalProcess } from "./process-utils.mjs";

const COMMAND_TIMEOUT_MS = 60_000;
const STALE_BUILD_MS = 14 * 24 * 60 * 60_000;
const BUILD_TIMEOUT_MS = 15 * 60_000;

function defaultBuildCacheRoot() {
    return process.env.IOS_SIMULATOR_BUILD_CACHE || path.join(os.homedir(), "Library", "Caches", "copilot-ios-simulator", "bridge");
}

async function sourceHash(nativeRoot) {
    const hash = createHash("sha256");
    hash.update(process.arch);
    const files = ["Package.swift"];
    const sourcesDir = path.join(nativeRoot, "Sources", "SimulatorBridge");
    for (const name of (await readdir(sourcesDir)).filter((file) => file.endsWith(".swift")).sort()) {
        files.push(path.join("Sources", "SimulatorBridge", name));
    }
    for (const file of files) {
        hash.update(file);
        hash.update(await readFile(path.join(nativeRoot, file)));
    }
    return hash.digest("hex").slice(0, 16);
}

export class NativeBridge {
    constructor({ nativeRoot, buildCacheRoot = defaultBuildCacheRoot(), registerChild = null }) {
        this.nativeRoot = nativeRoot;
        this.buildCacheRoot = buildCacheRoot;
        this.registerChild = registerChild;
        this.executablePath = null;
        this.buildPromise = null;
        this.child = null;
        this.nextId = 1;
        this.pending = new Map();
        this.stdoutBuffer = "";
        this.stderrBuffer = "";
        this.startPromise = null;
    }

    setChildRegistrar(registerChild) {
        this.registerChild = registerChild;
    }

    /**
     * Builds the Swift helper once per source revision into a shared cache, so sessions and
     * extension reloads reuse one binary instead of running `swift build` on every start.
     */
    ensureBuilt() {
        this.buildPromise ??= this.build().catch((error) => {
            this.buildPromise = null;
            throw error;
        });
        return this.buildPromise;
    }

    async build() {
        const hash = await sourceHash(this.nativeRoot);
        const scratchPath = path.join(this.buildCacheRoot, hash);
        const executable = path.join(scratchPath, "debug", "SimulatorBridge");
        const stamp = path.join(scratchPath, "build.stamp");
        const cached = await access(stamp)
            .then(() => access(executable))
            .then(() => true)
            .catch(() => false);
        if (!cached) {
            await mkdir(scratchPath, { recursive: true });
            try {
                await runCommand("swift", ["build", "--package-path", this.nativeRoot, "--scratch-path", scratchPath], {
                    timeoutMs: BUILD_TIMEOUT_MS,
                    errorCode: "native_build_failed",
                });
            } catch (error) {
                const detail = error.details?.stderr?.trim() || error.details?.stdout?.trim() || error.message;
                throw new AppError("native_build_failed", detail, 500);
            }
            await writeFile(stamp, `${new Date().toISOString()}\n`, "utf8");
            await this.pruneStaleBuilds(hash);
        } else {
            const now = new Date();
            await utimes(stamp, now, now).catch(() => {});
        }
        this.executablePath = executable;
        return executable;
    }

    /**
     * Each source revision gets its own build directory. Remove ones no extension has used for a
     * while; a running process keeps its (unlinked) binary regardless.
     */
    async pruneStaleBuilds(currentHash) {
        const entries = await readdir(this.buildCacheRoot).catch(() => []);
        for (const entry of entries) {
            if (entry === currentHash) {
                continue;
            }
            const dir = path.join(this.buildCacheRoot, entry);
            const used = await stat(path.join(dir, "build.stamp"))
                .then((info) => info.mtimeMs)
                .catch(() => stat(dir).then((info) => info.mtimeMs).catch(() => 0));
            if (Date.now() - used > STALE_BUILD_MS) {
                await rm(dir, { recursive: true, force: true }).catch(() => {});
            }
        }
    }

    async start() {
        if (this.child && !this.child.killed) {
            return;
        }
        if (this.startPromise) {
            await this.startPromise;
            return;
        }

        this.startPromise = this.startProcess();
        try {
            await this.startPromise;
        } finally {
            this.startPromise = null;
        }
    }

    async startProcess() {
        const executable = await this.ensureBuilt();
        const child = spawn(executable, [], {
            cwd: this.nativeRoot,
            stdio: ["pipe", "pipe", "pipe"],
        });
        this.child = child;
        this.stdoutBuffer = "";
        this.stderrBuffer = "";
        this.registerChild?.(child, { kind: "bridge", persist: false });

        child.stdin.on("error", () => {});
        child.stdout.on("data", (chunk) => this.handleStdout(chunk));
        child.stderr.on("data", (chunk) => {
            this.stderrBuffer += chunk.toString("utf8");
            if (this.stderrBuffer.length > 16_384) {
                this.stderrBuffer = this.stderrBuffer.slice(-16_384);
            }
        });
        child.on("exit", (code, signal) => {
            if (this.child === child) {
                this.child = null;
            }
            const pending = Array.from(this.pending.values());
            this.pending.clear();
            for (const entry of pending) {
                entry.reject(
                    new AppError(
                        "native_bridge_exited",
                        `Native bridge exited unexpectedly (${signal ?? code ?? "unknown"}).`,
                        502,
                    ),
                );
            }
        });
    }

    handleStdout(chunk) {
        this.stdoutBuffer += chunk.toString("utf8");
        while (true) {
            const newline = this.stdoutBuffer.indexOf("\n");
            if (newline === -1) {
                break;
            }
            const line = this.stdoutBuffer.slice(0, newline).trim();
            this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
            if (line.length > 0) {
                this.handleLine(line);
            }
        }
    }

    handleLine(line) {
        let payload;
        try {
            payload = JSON.parse(line);
        } catch {
            return;
        }

        const entry = this.pending.get(payload.id);
        if (!entry) {
            return;
        }
        this.pending.delete(payload.id);

        if (payload.ok) {
            entry.resolve(payload.result);
        } else {
            entry.reject(
                new AppError(
                    payload.error?.code ?? "native_bridge_error",
                    payload.error?.message ?? "Native bridge command failed.",
                    502,
                    payload.error,
                ),
            );
        }
    }

    async send(method, params = {}, { timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
        await this.start();
        const id = `native-${this.nextId++}`;
        const payload = `${JSON.stringify({ id, method, params })}\n`;
        const child = this.child;

        return await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pending.delete(id);
                // The bridge handles one command at a time; a wedged command would block every
                // later one, so replace the process.
                void this.stop();
                reject(new AppError("native_bridge_timeout", `Native bridge command timed out: ${method}`, 504));
            }, timeoutMs);

            this.pending.set(id, {
                resolve: (value) => {
                    clearTimeout(timeout);
                    resolve(value);
                },
                reject: (error) => {
                    clearTimeout(timeout);
                    reject(error);
                },
            });

            child.stdin.write(payload, "utf8", (error) => {
                if (error) {
                    clearTimeout(timeout);
                    this.pending.delete(id);
                    reject(new AppError("native_bridge_write_failed", error.message, 502));
                }
            });
        });
    }

    async notify(method, params = {}) {
        await this.start();
        const payload = `${JSON.stringify({ method, params })}\n`;
        await new Promise((resolve, reject) => {
            this.child.stdin.write(payload, "utf8", (error) => {
                if (error) {
                    reject(new AppError("native_bridge_write_failed", error.message, 502));
                } else {
                    resolve();
                }
            });
        });
    }

    async createStream(mode, { udid, fps, resolution }) {
        const executable = await this.ensureBuilt();
        const normalizedFps = fps === 60 ? 60 : 30;
        const normalizedResolution = resolution === 25 || resolution === 50 ? resolution : 100;
        const child = spawn(
            executable,
            [mode, "--udid", udid, "--fps", String(normalizedFps), "--resolution", String(normalizedResolution)],
            { cwd: this.nativeRoot, stdio: ["ignore", "pipe", "pipe"] },
        );
        this.registerChild?.(child, { kind: "stream", udid, persist: false });

        let stderr = "";
        child.stderr.on("data", (chunk) => {
            stderr += chunk.toString("utf8");
            if (stderr.length > 8_192) {
                stderr = stderr.slice(-8_192);
            }
        });

        child.stderrText = () => stderr.trim();
        return child;
    }

    createMjpegStream(options) {
        return this.createStream("stream-mjpeg", options);
    }

    createH264Stream(options) {
        return this.createStream("stream-h264", options);
    }

    async watchdogCommand({ stateDir, ownerId, ownerPid, ownerStartTime, graceSeconds, idleSeconds }) {
        const executable = await this.ensureBuilt();
        const args = ["watchdog", "--state-dir", stateDir, "--owner-id", ownerId, "--owner-pid", String(ownerPid)];
        if (ownerStartTime) {
            args.push("--owner-start", ownerStartTime);
        }
        if (graceSeconds) {
            args.push("--grace", String(graceSeconds));
        }
        if (idleSeconds) {
            args.push("--idle", String(idleSeconds));
        }
        return { executable, args };
    }

    async stop() {
        if (!this.child) {
            return;
        }

        const child = this.child;
        this.child = null;
        child.stdin.end();
        child.kill("SIGTERM");
        const exited = await Promise.race([
            once(child, "close").then(() => true),
            new Promise((resolve) => setTimeout(() => resolve(false), 2_000)),
        ]);
        if (!exited) {
            signalProcess(child.pid, "SIGKILL");
        }
    }
}
