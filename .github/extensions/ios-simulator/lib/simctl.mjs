import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError } from "./errors.mjs";
import { findLaunchdSim, listProcesses, runCommand, sleep, terminateProcess } from "./process-utils.mjs";

// Every simctl call is bounded. CoreSimulator can wedge (a stuck boot, a hung service), and one
// stuck call must never pin the extension or leave a process behind.
const TIMEOUTS = {
    list: 30_000,
    quick: 30_000,
    boot: 60_000,
    bootStatus: 180_000,
    shutdown: 60_000,
    install: 300_000,
    // First launches on a fresh simulator (or under load) can take well over 30s.
    launch: 90_000,
    log: 60_000,
    erase: 120_000,
};

let simctlPathPromise = null;

export function resolveSimctlPath() {
    if (process.env.IOS_SIMULATOR_SIMCTL) {
        return Promise.resolve(process.env.IOS_SIMULATOR_SIMCTL);
    }
    simctlPathPromise ??= runCommand("/usr/bin/xcrun", ["--find", "simctl"], { timeoutMs: 30_000 })
        .then(({ stdout }) => stdout.trim())
        .catch((error) => {
            simctlPathPromise = null;
            throw new AppError("simctl_missing", `Could not locate simctl via xcrun: ${error.message}`, 500);
        });
    return simctlPathPromise;
}

export async function simctl(args, { timeoutMs = TIMEOUTS.quick, ...options } = {}) {
    const executable = await resolveSimctlPath();
    try {
        return await runCommand(executable, args, { timeoutMs, errorCode: "simctl_error", ...options });
    } catch (error) {
        if (error instanceof AppError && error.code === "command_timeout") {
            throw new AppError(
                "simctl_timeout",
                `simctl ${args.join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s and was stopped. CoreSimulator is busy or stuck (often a simulator still starting up or an app's first launch); try again shortly.`,
                504,
            );
        }
        throw error;
    }
}

export function flattenDeviceList(devicesByRuntime) {
    const flattened = [];
    for (const [runtime, devices] of Object.entries(devicesByRuntime ?? {})) {
        for (const device of devices ?? []) {
            flattened.push({
                runtime,
                udid: device.udid,
                name: device.name,
                state: device.state,
                isAvailable: device.isAvailable !== false,
                deviceTypeIdentifier: device.deviceTypeIdentifier,
                lastUsedAt: device.lastUsedAt ?? null,
                dataPath: device.dataPath ?? null,
            });
        }
    }
    flattened.sort((a, b) => {
        const bootRankA = a.state === "Booted" ? 0 : 1;
        const bootRankB = b.state === "Booted" ? 0 : 1;
        if (bootRankA !== bootRankB) {
            return bootRankA - bootRankB;
        }
        return a.name.localeCompare(b.name);
    });
    return flattened;
}

let listInFlight = null;

/**
 * Concurrent callers (parallel tool calls, canvas refreshes, lifecycle ticks) share one
 * `simctl list` run instead of queueing several behind a busy CoreSimulatorService.
 */
export function listDevices() {
    listInFlight ??= (async () => {
        try {
            const { stdout } = await simctl(["list", "devices", "--json"], { timeoutMs: TIMEOUTS.list });
            let parsed;
            try {
                parsed = JSON.parse(stdout);
            } catch {
                throw new AppError("simctl_parse_error", "Failed to parse simctl device list JSON.", 500);
            }
            return flattenDeviceList(parsed.devices);
        } finally {
            listInFlight = null;
        }
    })();
    return listInFlight.then((devices) => devices.map((device) => ({ ...device })));
}

export async function deviceState(udid) {
    const devices = await listDevices();
    return devices.find((device) => device.udid === udid)?.state ?? null;
}

let deviceTypesPromise = null;
const screenProfiles = new Map();

async function deviceTypeBundlePath(identifier) {
    deviceTypesPromise ??= simctl(["list", "devicetypes", "--json"], { timeoutMs: TIMEOUTS.list })
        .then(({ stdout }) => new Map(JSON.parse(stdout).devicetypes.map((type) => [type.identifier, type.bundlePath])))
        .catch((error) => {
            deviceTypesPromise = null;
            throw error;
        });
    return (await deviceTypesPromise).get(identifier) ?? null;
}

/**
 * Screen size and scale from the device type's capabilities, used to express coordinates in
 * points (pixels / scale), the unit UIKit and accessibility frames use.
 */
export async function deviceScreenProfile(deviceTypeIdentifier) {
    if (!deviceTypeIdentifier) {
        return null;
    }
    if (screenProfiles.has(deviceTypeIdentifier)) {
        return screenProfiles.get(deviceTypeIdentifier);
    }
    let profile = null;
    try {
        const bundlePath = await deviceTypeBundlePath(deviceTypeIdentifier);
        if (bundlePath) {
            const { stdout } = await runCommand(
                "/usr/bin/plutil",
                ["-extract", "capabilities.ScreenDimensionsCapability", "json", "-o", "-", path.join(bundlePath, "Contents/Resources/capabilities.plist")],
                { timeoutMs: 10_000 },
            );
            const parsed = JSON.parse(stdout);
            const scale = Number(parsed["main-screen-scale"]);
            const width = Number(parsed["main-screen-width"]);
            const height = Number(parsed["main-screen-height"]);
            if (scale > 0 && width > 0 && height > 0) {
                profile = { scale, width, height };
            }
        }
    } catch {
        profile = null;
    }
    screenProfiles.set(deviceTypeIdentifier, profile);
    return profile;
}

/**
 * Boots a simulator and waits until it is ready. `alreadyRunning` is true when something else
 * booted it first, in which case it is not ours to shut down.
 */
export async function bootDevice(udid, { bootTimeoutMs = TIMEOUTS.bootStatus } = {}) {
    let alreadyRunning = false;
    try {
        await simctl(["boot", udid], { timeoutMs: TIMEOUTS.boot });
    } catch (error) {
        if (!(error instanceof AppError) || !/current state: Boot(ed|ing)/.test(error.message)) {
            throw error;
        }
        alreadyRunning = true;
    }
    try {
        await simctl(["bootstatus", udid, "-b"], { timeoutMs: bootTimeoutMs });
    } catch (error) {
        if (error instanceof AppError && error.code === "simctl_timeout") {
            throw new AppError("boot_timeout", `Simulator ${udid} did not finish booting within ${Math.round(bootTimeoutMs / 1000)}s.`, 504);
        }
        throw error;
    }
    await waitForSpringBoard(udid);
    return { alreadyRunning };
}

/**
 * `bootstatus` returns before the home screen exists; on a cold boot SpringBoard can take another
 * half minute. It records its pid as the state of this notification once startup finishes.
 */
export async function waitForSpringBoard(udid, { timeoutMs = 120_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        let state;
        try {
            const { stdout } = await simctl(["spawn", udid, "notifyutil", "-g", "com.apple.springboard.finishedstartup"], {
                timeoutMs: 15_000,
            });
            state = Number(stdout.trim().split(/\s+/).at(-1));
        } catch {
            // Not an iOS runtime, or notifyutil is unavailable: nothing more to wait for.
            return false;
        }
        if (Number.isFinite(state) && state !== 0) {
            return true;
        }
        await sleep(1_000);
    }
    return false;
}

export async function shutdownDevice(udid, { timeoutMs = TIMEOUTS.shutdown } = {}) {
    try {
        await simctl(["shutdown", udid], { timeoutMs });
    } catch (error) {
        if (error instanceof AppError && /current state: Shutdown|already shutdown/i.test(error.message)) {
            return;
        }
        throw error;
    }
}

/**
 * Shuts a device down, escalating to killing its `launchd_sim` when `simctl shutdown` hangs or
 * fails. `identity` (pid + start time of the launchd_sim we booted) prevents killing a boot
 * instance someone else started after ours ended.
 */
export async function forceShutdownDevice(udid, { identity = null, timeoutMs = TIMEOUTS.shutdown } = {}) {
    let shutdownError = null;
    try {
        await shutdownDevice(udid, { timeoutMs });
        return { udid, state: "Shutdown", escalated: false };
    } catch (error) {
        shutdownError = error;
    }

    const rows = await listProcesses().catch(() => []);
    const launchd = findLaunchdSim(rows, udid);
    if (launchd && (!identity || (identity.pid === launchd.pid && identity.startTime === launchd.startTime))) {
        await terminateProcess(launchd.pid, { startTime: launchd.startTime, signal: "SIGTERM", graceMs: 5_000 });
    }
    for (let attempt = 0; attempt < 20; attempt += 1) {
        const state = await deviceState(udid).catch(() => null);
        if (state === "Shutdown" || state === null) {
            return { udid, state: state ?? "Unknown", escalated: true, error: shutdownError?.message };
        }
        if (attempt === 10) {
            await shutdownDevice(udid, { timeoutMs: 20_000 }).catch(() => {});
        }
        await sleep(500);
    }
    throw new AppError("shutdown_failed", `Simulator ${udid} could not be shut down: ${shutdownError?.message ?? "still running"}`, 500);
}

export async function launchdSimIdentity(udid) {
    const rows = await listProcesses().catch(() => []);
    const launchd = findLaunchdSim(rows, udid);
    return launchd ? { pid: launchd.pid, startTime: launchd.startTime } : null;
}

export async function screenshotPngBuffer(udid) {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "simctl-shot-"));
    const outputPath = path.join(tempDir, "capture.png");
    try {
        await simctl(["io", udid, "screenshot", "--type=png", outputPath], { timeoutMs: TIMEOUTS.quick });
        const data = await readFile(outputPath);
        if (!data || data.length === 0) {
            throw new AppError("screenshot_failed", "Simulator screenshot returned empty image data.", 502);
        }
        return data;
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
}

export function parsePngDimensions(buffer) {
    if (!buffer || buffer.length < 24 || buffer.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
        throw new AppError("png_parse_error", "Screenshot payload is not a PNG image.", 500);
    }
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export async function bundleIdForApp(appPath) {
    try {
        const { stdout } = await runCommand(
            "/usr/bin/plutil",
            ["-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(appPath, "Info.plist")],
            { timeoutMs: 10_000 },
        );
        return stdout.trim() || null;
    } catch {
        return null;
    }
}

export async function installApp(udid, appPath) {
    await simctl(["install", udid, appPath], { timeoutMs: TIMEOUTS.install });
}

export async function launchApp(udid, bundleId, { args = [], env = {}, terminateExisting = true } = {}) {
    const childEnv = { ...process.env };
    for (const [key, value] of Object.entries(env ?? {})) {
        childEnv[`SIMCTL_CHILD_${key}`] = String(value);
    }
    const launchArgs = ["launch"];
    if (terminateExisting) {
        launchArgs.push("--terminate-running-process");
    }
    launchArgs.push(udid, bundleId, ...args.map(String));
    const { stdout } = await simctl(launchArgs, { timeoutMs: TIMEOUTS.launch, env: childEnv });
    const match = stdout.match(/:\s*(\d+)\s*$/m);
    return { bundleId, pid: match ? Number(match[1]) : null };
}

export async function terminateApp(udid, bundleId) {
    try {
        await simctl(["terminate", udid, bundleId]);
        return { bundleId, terminated: true };
    } catch (error) {
        if (error instanceof AppError && /found nothing to terminate|not running|No such process/i.test(error.message)) {
            return { bundleId, terminated: false };
        }
        throw error;
    }
}

export async function uninstallApp(udid, bundleId) {
    await simctl(["uninstall", udid, bundleId], { timeoutMs: TIMEOUTS.install });
}

export async function listApps(udid) {
    const { stdout } = await simctl(["listapps", udid]);
    const { stdout: jsonText } = await runCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
        input: stdout,
        timeoutMs: 10_000,
    });
    const apps = JSON.parse(jsonText);
    return Object.entries(apps)
        .map(([bundleId, info]) => ({
            bundleId,
            name: info.CFBundleDisplayName ?? info.CFBundleName ?? bundleId,
            type: info.ApplicationType ?? null,
            version: info.CFBundleShortVersionString ?? null,
        }))
        .sort((a, b) => (a.type === b.type ? a.bundleId.localeCompare(b.bundleId) : a.type === "User" ? -1 : 1));
}

export async function openUrl(udid, url) {
    await simctl(["openurl", udid, url], { timeoutMs: TIMEOUTS.launch });
}

export async function setAppearance(udid, appearance) {
    await simctl(["ui", udid, "appearance", appearance]);
}

export async function setLocation(udid, latitude, longitude) {
    await simctl(["location", udid, "set", `${latitude},${longitude}`]);
}

export async function clearLocation(udid) {
    await simctl(["location", udid, "clear"]);
}

export async function setPrivacy(udid, action, service, bundleId) {
    const args = ["privacy", udid, action, service];
    if (bundleId) {
        args.push(bundleId);
    }
    await simctl(args);
}

export async function sendPush(udid, bundleId, payload) {
    await simctl(["push", udid, bundleId, "-"], { input: JSON.stringify(payload) });
}

export async function overrideStatusBar(udid, overrides) {
    const flags = {
        time: "--time",
        dataNetwork: "--dataNetwork",
        wifiMode: "--wifiMode",
        wifiBars: "--wifiBars",
        cellularMode: "--cellularMode",
        cellularBars: "--cellularBars",
        operatorName: "--operatorName",
        batteryState: "--batteryState",
        batteryLevel: "--batteryLevel",
    };
    const args = ["status_bar", udid, "override"];
    for (const [key, flag] of Object.entries(flags)) {
        if (overrides?.[key] !== undefined) {
            args.push(flag, String(overrides[key]));
        }
    }
    if (args.length === 3) {
        throw new AppError("invalid_status_bar", "Provide at least one status bar override.", 400);
    }
    await simctl(args);
}

export async function clearStatusBar(udid) {
    await simctl(["status_bar", udid, "clear"]);
}

export async function setPasteboard(udid, text) {
    await simctl(["pbcopy", udid], { input: text });
}

export async function getPasteboard(udid) {
    const { stdout } = await simctl(["pbpaste", udid]);
    return stdout;
}

export async function addMedia(udid, paths) {
    await simctl(["addmedia", udid, ...paths], { timeoutMs: TIMEOUTS.install });
}

export async function eraseDevice(udid) {
    await simctl(["erase", udid], { timeoutMs: TIMEOUTS.erase });
}

export async function readLogs(udid, { last = "2m", predicate = null, maxLines = 200 } = {}) {
    const args = ["spawn", udid, "log", "show", "--style", "compact", "--last", last];
    if (predicate) {
        args.push("--predicate", predicate);
    }
    const { stdout } = await simctl(args, { timeoutMs: TIMEOUTS.log, maxCaptureBytes: 16 * 1024 * 1024 });
    const lines = stdout.split("\n").filter((line) => line.length > 0 && !line.startsWith("Timestamp"));
    return { lines: lines.slice(-maxLines), totalLines: lines.length, truncated: lines.length > maxLines };
}
