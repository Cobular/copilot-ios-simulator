import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
    classifyOwners,
    OwnershipLedger,
    ownerEndKind,
    pruneDevices,
    reapDeadOwners,
    reapingIsStale,
    selectDevicesToShutdown,
} from "../.github/extensions/ios-simulator/lib/ownership-ledger.mjs";

const MIN = 60_000;
const policy = { idleMs: 10 * MIN, unattendedMs: 60 * MIN, sessionEndedGraceMs: 5_000, crashGraceMs: 45_000 };

function bootedDevice(overrides = {}) {
    return {
        bootedByExtension: true,
        bootState: "booted",
        bootedAt: 0,
        lastActivityAt: 0,
        identity: { pid: 100, startTime: "Tue Dec 1 12:00:00 2026" },
        claims: {},
        responsibleOwnerId: null,
        ...overrides,
    };
}

function ledgerWith({ owners = {}, devices = {} } = {}) {
    return { version: 1, owners, devices, children: {} };
}

test("an owner's own simulator is never shut down while it holds a canvas or recent agent claim", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({
        owners: { a: { pid: 1, sessionId: "s1" } },
        devices: {
            U1: bootedDevice({ responsibleOwnerId: "a", claims: { a: { canvases: 1, agent: false, lastActivityAt: now - 30 * MIN } } }),
            U2: bootedDevice({ responsibleOwnerId: "a", claims: { a: { canvases: 0, agent: true, lastActivityAt: now - 5 * MIN } } }),
        },
    });
    const selected = selectDevicesToShutdown(ledger, { now, live: new Set(["a"]), reaperId: "a", ...policy });
    assert.deepEqual(selected, []);
});

test("a simulator shuts down 10 minutes after its last use once nothing holds it", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({
        owners: { a: { pid: 1 } },
        devices: {
            fresh: bootedDevice({ responsibleOwnerId: "a", lastActivityAt: now - 9 * MIN }),
            stale: bootedDevice({ responsibleOwnerId: "a", lastActivityAt: now - 11 * MIN }),
        },
    });
    const selected = selectDevicesToShutdown(ledger, { now, live: new Set(["a"]), reaperId: "a", ...policy });
    assert.deepEqual(selected.map((item) => [item.udid, item.reason]), [["stale", "idle"]]);
    assert.equal(ledger.devices.stale.bootState, "reaping");
    assert.equal(ledger.devices.fresh.bootState, "booted");
});

test("an open canvas nobody has used for an hour stops holding the simulator", () => {
    const now = 200 * MIN;
    const ledger = ledgerWith({
        devices: {
            U: bootedDevice({ responsibleOwnerId: "a", claims: { a: { canvases: 1, agent: false, lastActivityAt: now - 61 * MIN } } }),
        },
    });
    const selected = selectDevicesToShutdown(ledger, { now, live: new Set(["a"]), reaperId: "a", ...policy });
    assert.deepEqual(selected.map((item) => item.reason), ["unattended"]);
});

test("simulators the user booted are never selected", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({
        devices: { U: { bootedByExtension: false, claims: {}, lastActivityAt: 0, releaseNow: "session-ended" } },
    });
    assert.deepEqual(selectDevicesToShutdown(ledger, { now, live: new Set(), reaperId: "x", ...policy }), []);
});

test("a device another live session still uses survives this session's release", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({
        devices: {
            U: bootedDevice({
                responsibleOwnerId: null,
                releaseNow: "session-ended",
                claims: { b: { canvases: 1, agent: false, lastActivityAt: now - MIN } },
            }),
        },
    });
    assert.deepEqual(selectDevicesToShutdown(ledger, { now, live: new Set(["b"]), reaperId: "x", ...policy }), []);
});

test("a device being reaped is not selected twice until the reap goes stale", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({
        devices: { U: bootedDevice({ bootState: "reaping", reapingSince: now - MIN, releaseNow: "session-ended" }) },
    });
    assert.deepEqual(selectDevicesToShutdown(ledger, { now, live: new Set(), reaperId: "x", ...policy }), []);
    ledger.devices.U.reapingSince = now - 4 * MIN;
    assert.equal(selectDevicesToShutdown(ledger, { now, live: new Set(), reaperId: "x", ...policy }).length, 1);
});

test("after sleep, idle shutdowns are suppressed but released devices still go", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({
        devices: {
            idle: bootedDevice({ lastActivityAt: now - 30 * MIN }),
            released: bootedDevice({ releaseNow: "host-exited" }),
        },
    });
    const selected = selectDevicesToShutdown(ledger, { now, live: new Set(), reaperId: "x", includeIdle: false, ...policy });
    assert.deepEqual(selected.map((item) => item.udid), ["released"]);
});

test("owner end kind distinguishes session end, app quit and extension exit", () => {
    assert.equal(ownerEndKind({ endReason: "session-shutdown", hostPid: 5 }, () => false), "session-ended");
    assert.equal(ownerEndKind({ endReason: null, hostPid: 5 }, () => false), "host-exited");
    assert.equal(ownerEndKind({ endReason: "signal", hostPid: 5 }, () => true), "extension-exited");
    assert.equal(ownerEndKind({ endReason: null }, () => false), "extension-exited");
});

test("a reloaded extension in the same session inherits the agent hold, not the canvas count", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({
        owners: {
            old: { pid: 1, sessionId: "s1", endReason: "signal", deadSince: now - 50_000 },
            fresh: { pid: 2, sessionId: "s1" },
        },
        devices: {
            U: bootedDevice({
                responsibleOwnerId: "old",
                claims: {
                    old: { canvases: 1, agent: true, lastActivityAt: now - 2 * MIN },
                    fresh: { canvases: 1, agent: false, lastActivityAt: now - MIN },
                },
            }),
        },
    });
    const { reaped } = reapDeadOwners(ledger, { now, live: new Set(["fresh"]), dead: new Set(["old"]), ...policy, isHostAlive: () => true });
    assert.deepEqual(reaped, [{ ownerId: "old", successorId: "fresh" }]);
    assert.deepEqual(ledger.devices.U.claims, { fresh: { canvases: 1, agent: true, lastActivityAt: now - MIN } });
    assert.equal(ledger.devices.U.responsibleOwnerId, "fresh");
    assert.equal(ledger.owners.old, undefined);
});

test("dead owners wait out their grace period before being reaped", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({
        owners: { crashed: { pid: 1, sessionId: "s1", hostPid: 9, deadSince: now - 20_000 } },
        devices: { U: bootedDevice({ responsibleOwnerId: "crashed" }) },
    });
    const run = () => reapDeadOwners(ledger, { now, live: new Set(), dead: new Set(["crashed"]), ...policy, isHostAlive: () => true });
    assert.deepEqual(run().reaped, []);
    ledger.owners.crashed.deadSince = now - 46_000;
    assert.equal(run().reaped.length, 1);
});

test("an extension crash leaves its simulator to the idle timeout; an app quit releases it", () => {
    const now = 100 * MIN;
    for (const [hostAlive, expected] of [
        [true, undefined],
        [false, "host-exited"],
    ]) {
        const ledger = ledgerWith({
            owners: { dead: { pid: 1, sessionId: "s1", hostPid: 9, deadSince: now - 5 * MIN } },
            devices: {
                U: bootedDevice({ responsibleOwnerId: "dead", claims: { dead: { canvases: 1, agent: true, lastActivityAt: now - 3 * MIN } } }),
            },
        });
        reapDeadOwners(ledger, { now, live: new Set(), dead: new Set(["dead"]), ...policy, isHostAlive: () => hostAlive });
        const device = ledger.devices.U;
        assert.equal(device.releaseNow, expected);
        assert.equal(device.lastActivityAt, now - 3 * MIN);
        const selected = selectDevicesToShutdown(ledger, { now, live: new Set(), reaperId: "x", ...policy });
        assert.equal(selected.length, hostAlive ? 0 : 1);
    }
});

test("dead owners' recorded helper processes are returned for cleanup", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({ owners: { dead: { pid: 1, endReason: "session-shutdown", deadSince: now - 6_000 } } });
    ledger.children = { 42: { pid: 42, ownerId: "dead", kind: "recorder" }, 43: { pid: 43, ownerId: "other", kind: "recorder" } };
    const { children } = reapDeadOwners(ledger, { now, live: new Set(), dead: new Set(["dead"]), ...policy });
    assert.deepEqual(children.map((child) => child.pid), [42]);
    assert.deepEqual(Object.keys(ledger.children), ["43"]);
});

test("classifyOwners stamps deadSince once and clears it for live owners", () => {
    const ledger = ledgerWith({ owners: { a: { pid: 1 }, b: { pid: 2, deadSince: 5 } } });
    const { live, dead } = classifyOwners(ledger, { now: 10, isOwnerAlive: (owner) => owner.pid === 2 });
    assert.deepEqual([...live], ["b"]);
    assert.deepEqual([...dead], ["a"]);
    assert.equal(ledger.owners.a.deadSince, 10);
    assert.equal(ledger.owners.b.deadSince, null);
    classifyOwners(ledger, { now: 20, isOwnerAlive: () => false });
    assert.equal(ledger.owners.a.deadSince, 10);
});

test("pruneDevices forgets simulators that stopped or were rebooted by someone else", () => {
    const ledger = ledgerWith({
        devices: {
            stopped: bootedDevice(),
            rebooted: bootedDevice(),
            ours: bootedDevice(),
            unknownIdentity: bootedDevice({ identity: null }),
            booting: bootedDevice({ bootState: "booting" }),
        },
    });
    const same = { pid: 100, startTime: "Tue Dec 1 12:00:00 2026" };
    const dropped = pruneDevices(ledger, {
        stopped: { state: "Shutdown", launchd: null },
        rebooted: { state: "Booted", launchd: { pid: 200, startTime: "Tue Dec 1 13:00:00 2026" } },
        ours: { state: "Booted", launchd: same },
        unknownIdentity: { state: "Booted", launchd: same },
    });
    assert.deepEqual(dropped.map((item) => item.udid).sort(), ["rebooted", "stopped"]);
    assert.deepEqual(Object.keys(ledger.devices).sort(), ["booting", "ours", "unknownIdentity"]);
    assert.deepEqual(ledger.devices.unknownIdentity.identity, same);
});

test("ledger updates are serialized across concurrent writers", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ledger-test-"));
    try {
        const writers = Array.from({ length: 4 }, () => new OwnershipLedger({ dir }));
        await Promise.all(
            Array.from({ length: 40 }, (_, index) =>
                writers[index % writers.length].update((ledger) => {
                    ledger.owners[`o${index}`] = { pid: index };
                }),
            ),
        );
        const ledger = await new OwnershipLedger({ dir }).read();
        assert.equal(Object.keys(ledger.owners).length, 40);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("a lock left by a dead process is broken; a corrupt ledger is set aside", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ledger-test-"));
    try {
        const store = new OwnershipLedger({ dir });
        await mkdir(store.lockDir);
        await writeFile(path.join(store.lockDir, "owner"), "999999\n");
        await writeFile(store.file, "{ not json");
        await store.update(
            (ledger) => {
                ledger.owners.x = { pid: 1 };
            },
            { timeoutMs: 2_000 },
        );
        const saved = JSON.parse(await readFile(store.file, "utf8"));
        assert.deepEqual(Object.keys(saved.owners), ["x"]);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("an ending session releases the devices it is still responsible for", () => {
    const now = 100 * MIN;
    const ledger = ledgerWith({
        devices: { U: bootedDevice({ responsibleOwnerId: "ending", releaseNow: "session-ended", lastActivityAt: now }) },
    });
    // The ending owner is still alive but excluded from `live` for its own session-end pass.
    const selected = selectDevicesToShutdown(ledger, { now, live: new Set(), reaperId: "ending", ...policy });
    assert.deepEqual(selected.map((item) => item.reason), ["session-ended"]);
});

test("a reap abandoned by a dead reaper is retried at once", () => {
    const now = 100 * MIN;
    const device = bootedDevice({ bootState: "reaping", reapingSince: now - 1_000, reapingBy: "gone-owner" });
    assert.equal(reapingIsStale(device, now, new Set(["other"])), true);
    assert.equal(reapingIsStale(device, now, new Set(["gone-owner"])), false);
    assert.equal(reapingIsStale({ ...device, reapingBy: "me" }, now, new Set(), "me"), false);
    assert.equal(reapingIsStale({ ...device, reapingBy: `watchdog-${process.pid}` }, now, new Set()), false);
    assert.equal(reapingIsStale({ ...device, reapingBy: "watchdog-999999" }, now, new Set()), true);
});

test("breaking a stale lock never removes a live one", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ledger-test-"));
    try {
        const store = new OwnershipLedger({ dir });
        await mkdir(store.lockDir);
        await writeFile(path.join(store.lockDir, "owner"), `${process.pid}:live\n`);
        assert.equal(await store.staleLockToken(), undefined, "a lock held by a live pid is not stale");
        // A waiter that saw an older, dead holder must put the live lock back.
        await store.breakStaleLock("999999:dead");
        assert.equal((await readFile(path.join(store.lockDir, "owner"), "utf8")).trim(), `${process.pid}:live`);
        // Releasing a lock someone else holds is a no-op.
        store.heldToken = "someone-else";
        await store.releaseLock();
        assert.equal((await readFile(path.join(store.lockDir, "owner"), "utf8")).trim(), `${process.pid}:live`);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
