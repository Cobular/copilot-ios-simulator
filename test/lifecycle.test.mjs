import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DeviceSessionManager } from "../.github/extensions/ios-simulator/lib/device-session-manager.mjs";
import { Lifecycle } from "../.github/extensions/ios-simulator/lib/lifecycle.mjs";
import { OwnershipLedger } from "../.github/extensions/ios-simulator/lib/ownership-ledger.mjs";

const UDID = "76EB758B-2DF6-43F2-95FF-CF1A3395BCE7";

async function setup({ bootResult = { alreadyRunning: false } } = {}) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lifecycle-test-"));
    const ledger = new OwnershipLedger({ dir });
    let state = "Shutdown";
    const simctlApi = {
        listDevices: async () => [
            { udid: UDID, name: "Test", runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-0", state, isAvailable: true },
        ],
        bootDevice: async () => {
            state = "Booted";
            return bootResult;
        },
        forceShutdownDevice: async () => {
            state = "Shutdown";
        },
        screenshotPngBuffer: async () => {
            throw new Error("no screen in tests");
        },
    };
    const lifecycle = new Lifecycle({
        ledger,
        sessionId: "s1",
        config: { idleMs: 600_000, unattendedMs: 3_600_000, crashGraceMs: 45_000, sessionEndedGraceMs: 5_000, tickMs: 60_000, activityFlushMs: 20_000 },
        deps: { launchdSimIdentity: async () => ({ pid: 4242, startTime: "Tue Dec 1 15:00:00 2026" }) },
    });
    const manager = new DeviceSessionManager({ simctlApi });
    manager.setLifecycle(lifecycle);
    return { dir, ledger, manager, lifecycle };
}

test("booting a device whose stale ledger entry still says booted keeps ownership", async () => {
    const { dir, ledger, manager } = await setup();
    try {
        await ledger.update((data) => {
            data.devices[UDID] = {
                bootedByExtension: true,
                bootState: "booted",
                identity: { pid: 1, startTime: "Mon Nov 30 09:00:00 2026" },
                claims: {},
            };
        });
        // While the boot runs, the old identity must be gone, so a concurrent check cannot mistake
        // the new boot for someone else's reboot.
        await manager.lifecycle.recordBootIntent(UDID);
        const during = (await ledger.read()).devices[UDID];
        assert.equal(during.bootState, "booting");
        assert.equal(during.identity, null);
        await manager.bootDevice(UDID);
        const device = (await ledger.read()).devices[UDID];
        assert.equal(device.bootedByExtension, true);
        assert.equal(device.bootState, "booted");
        assert.deepEqual(device.identity, { pid: 4242, startTime: "Tue Dec 1 15:00:00 2026" });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("a device someone else booted first is adopted, not owned", async () => {
    const { dir, ledger, manager, lifecycle } = await setup({ bootResult: { alreadyRunning: true } });
    try {
        await lifecycle.claimAgent(UDID);
        await manager.bootDevice(UDID);
        const device = (await ledger.read()).devices[UDID];
        assert.equal(device.bootedByExtension, false);
        assert.equal(lifecycle.isBootedByExtension(UDID), false);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
