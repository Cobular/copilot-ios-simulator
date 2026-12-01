// End-to-end lifecycle checks against a real simulator. Not part of `npm test`: it boots and shuts
// down the simulator you name, so point it at a throwaway device.
//
//   xcrun simctl create "Lifecycle E2E" "iPhone 17"
//   IOS_SIMULATOR_E2E_UDID=<udid> node test/e2e/lifecycle.e2e.mjs
//
// Scenarios: an extension crash with the app still running (kept until idle), an app quit
// (released), a session end (shut down at once), and a simulator the user booted (never touched).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NativeBridge } from "../../.github/extensions/ios-simulator/lib/native-bridge.mjs";
import { isPidAlive, runCommand, sleep } from "../../.github/extensions/ios-simulator/lib/process-utils.mjs";
import { deviceState, shutdownDevice } from "../../.github/extensions/ios-simulator/lib/simctl.mjs";

const udid = process.env.IOS_SIMULATOR_E2E_UDID;
if (!udid) {
    console.error("Set IOS_SIMULATOR_E2E_UDID to a throwaway simulator's UDID.");
    process.exit(2);
}
const ownerScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "owner.mjs");
const IDLE_MS = 30_000;
const GRACE_MS = 5_000;
const stateDir = await mkdtemp(path.join(os.tmpdir(), "ios-sim-e2e-"));
const children = new Set();

// Build the Swift helper up front so build time does not count against the idle window.
await new NativeBridge({ nativeRoot: path.resolve(path.dirname(ownerScript), "../../.github/extensions/ios-simulator/native") }).ensureBuilt();

function log(message) {
    console.log(`[${new Date().toISOString().slice(11, 19)}] ${message}`);
}

function startHost() {
    const host = spawn("/bin/sleep", ["3600"], { stdio: "ignore" });
    children.add(host);
    return host;
}

async function startOwner(mode, host, sessionId) {
    const child = spawn(process.execPath, [ownerScript, mode, udid, sessionId], {
        stdio: ["ignore", "pipe", "inherit"],
        env: {
            ...process.env,
            IOS_SIMULATOR_STATE_DIR: stateDir,
            COPILOT_EXTENSION_PARENT_PID: String(host.pid),
            E2E_IDLE_MS: String(IDLE_MS),
            E2E_GRACE_MS: String(GRACE_MS),
        },
    });
    children.add(child);
    const messages = [];
    let buffer = "";
    child.stdout.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) !== -1) {
            messages.push(JSON.parse(buffer.slice(0, index)));
            buffer = buffer.slice(index + 1);
        }
    });
    const deadline = Date.now() + 240_000;
    while (!messages.some((message) => message.ready)) {
        if (Date.now() > deadline || child.exitCode !== null) {
            throw new Error(`owner (${mode}) did not become ready`);
        }
        await sleep(200);
    }
    return { child, messages, watchdogPid: messages.find((message) => message.ready).watchdogPid };
}

async function waitForState(expected, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if ((await deviceState(udid)) === expected) {
            return true;
        }
        await sleep(1_000);
    }
    return false;
}

async function ensureShutdown() {
    await shutdownDevice(udid).catch(() => {});
    assert.ok(await waitForState("Shutdown", 60_000), "could not reset the simulator to Shutdown");
}

async function ledger() {
    return JSON.parse(await readFile(path.join(stateDir, "ledger.json"), "utf8"));
}

async function scenario(name, fn) {
    if (process.env.E2E_ONLY && !name.includes(process.env.E2E_ONLY)) {
        return;
    }
    log(`--- ${name}`);
    await ensureShutdown();
    await fn();
    log(`ok: ${name}`);
}

try {
    await scenario("extension crash while the app runs: kept until idle, then shut down", async () => {
        const host = startHost();
        const owner = await startOwner("boot", host, "crash-session");
        assert.equal(await deviceState(udid), "Booted");
        assert.ok(owner.watchdogPid, "watchdog should be running");
        const killedAt = Date.now();
        owner.child.kill("SIGKILL");
        await sleep(GRACE_MS + 6_000);
        assert.equal(await deviceState(udid), "Booted", "must survive the reload grace period");
        assert.deepEqual(Object.keys((await ledger()).owners), [], "the dead owner is reaped");
        assert.ok(await waitForState("Shutdown", IDLE_MS + 30_000), "should shut down once idle");
        log(`shut down ${Math.round((Date.now() - killedAt) / 1000)}s after the crash`);
        await sleep(6_000);
        assert.equal(isPidAlive(owner.watchdogPid), false, "watchdog exits when done");
        host.kill();
    });

    await scenario("app quit (host gone too): released after the short grace", async () => {
        const host = startHost();
        const owner = await startOwner("boot", host, "quit-session");
        assert.equal(await deviceState(udid), "Booted");
        const killedAt = Date.now();
        owner.child.kill("SIGKILL");
        host.kill("SIGKILL");
        assert.ok(await waitForState("Shutdown", 60_000), "should shut down after the app quits");
        const elapsed = Date.now() - killedAt;
        log(`shut down ${Math.round(elapsed / 1000)}s after the quit`);
        assert.ok(elapsed < IDLE_MS, "must not wait for the idle timeout");
    });

    await scenario("app quit after its extensions: the watchdog notices the app is gone", async () => {
        const host = startHost();
        const owner = await startOwner("boot", host, "late-quit-session");
        const killedAt = Date.now();
        owner.child.kill("SIGKILL");
        await sleep(3_000);
        host.kill("SIGKILL");
        assert.ok(await waitForState("Shutdown", IDLE_MS), "should shut down without waiting for the idle timeout");
        log(`shut down ${Math.round((Date.now() - killedAt) / 1000)}s after the extension died`);
    });

    await scenario("session end: shut down immediately by the extension itself", async () => {
        const host = startHost();
        const startedAt = Date.now();
        const owner = await startOwner("boot-then-end", host, "ending-session");
        await new Promise((resolve) => owner.child.once("exit", resolve));
        assert.ok(owner.messages.some((message) => message.ended));
        assert.ok(await waitForState("Shutdown", 15_000), "endSession should shut it down");
        log(`session ended ${Math.round((Date.now() - startedAt) / 1000)}s after start`);
        host.kill();
    });

    await scenario("simulator the user booted: never shut down, even when the app quits", async () => {
        await runCommand("/usr/bin/xcrun", ["simctl", "boot", udid], { timeoutMs: 120_000 });
        await runCommand("/usr/bin/xcrun", ["simctl", "bootstatus", udid, "-b"], { timeoutMs: 240_000 });
        const host = startHost();
        const owner = await startOwner("claim", host, "user-session");
        const device = (await ledger()).devices[udid];
        assert.equal(device.bootedByExtension, false, "an adopted simulator is not ours");
        owner.child.kill("SIGKILL");
        host.kill("SIGKILL");
        await sleep(GRACE_MS + IDLE_MS + 10_000);
        assert.equal(await deviceState(udid), "Booted", "the user's simulator must keep running");
    });
    log("all scenarios passed");
} finally {
    for (const child of children) {
        child.kill("SIGKILL");
    }
    await ensureShutdown().catch(() => {});
    await rm(stateDir, { recursive: true, force: true });
}
