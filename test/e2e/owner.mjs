// A stand-in for one extension process, driven by lifecycle.e2e.mjs. It uses the real lifecycle,
// ledger, simctl wrapper and Swift watchdog, with short timeouts.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceSessionManager } from "../../.github/extensions/ios-simulator/lib/device-session-manager.mjs";
import { Lifecycle } from "../../.github/extensions/ios-simulator/lib/lifecycle.mjs";
import { OwnershipLedger } from "../../.github/extensions/ios-simulator/lib/ownership-ledger.mjs";
import { listProcesses } from "../../.github/extensions/ios-simulator/lib/process-utils.mjs";
import * as simctl from "../../.github/extensions/ios-simulator/lib/simctl.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.github/extensions/ios-simulator");
const [mode, udid, sessionId] = process.argv.slice(2);
const config = {
    idleMs: Number(process.env.E2E_IDLE_MS),
    unattendedMs: 10 * 60_000,
    crashGraceMs: Number(process.env.E2E_GRACE_MS),
    sessionEndedGraceMs: 2_000,
    tickMs: 3_000,
    activityFlushMs: 1_000,
};

const manager = new DeviceSessionManager({ nativeRoot: path.join(root, "native") });
const lifecycle = new Lifecycle({
    ledger: new OwnershipLedger(),
    sessionId,
    log: (message) => process.stderr.write(`[owner ${process.pid}] ${message}\n`),
    config,
    deps: {
        listDevices: simctl.listDevices,
        listProcesses,
        launchdSimIdentity: simctl.launchdSimIdentity,
        forceShutdownDevice: simctl.forceShutdownDevice,
        spawnWatchdog: async (options) => {
            const { executable, args } = await manager.nativeBridge.watchdogCommand({
                ...options,
                graceSeconds: config.crashGraceMs / 1000,
                idleSeconds: config.idleMs / 1000,
            });
            return Lifecycle.spawnDetached(executable, args);
        },
    },
});
manager.setLifecycle(lifecycle);
await lifecycle.start();

const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

if (mode === "boot" || mode === "claim") {
    await lifecycle.claimAgent(udid);
    if (mode === "boot") {
        await manager.bootDevice(udid);
        lifecycle.activity(udid);
        await lifecycle.flushClaims();
    }
    await lifecycle.ensureWatchdog();
    say({ ready: true, watchdogPid: lifecycle.watchdog?.pid ?? null });
} else if (mode === "boot-then-end") {
    await lifecycle.claimAgent(udid);
    await manager.bootDevice(udid);
    await lifecycle.ensureWatchdog();
    say({ ready: true, watchdogPid: lifecycle.watchdog?.pid ?? null });
    await lifecycle.endSession();
    say({ ended: true });
    process.exit(0);
}

// Stay alive until killed; the driver decides how this owner dies. Exit if the driver is gone.
const driver = process.ppid;
setInterval(() => {
    if (process.ppid !== driver) {
        process.exit(1);
    }
}, 1_000);
