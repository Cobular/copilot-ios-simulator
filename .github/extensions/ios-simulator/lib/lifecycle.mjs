import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
    classifyOwners,
    ensureDevice,
    pruneDevices,
    reapDeadOwners,
    selectDevicesToShutdown,
} from "./ownership-ledger.mjs";
import { findLaunchdSim, isPidAlive, processStartTime, signalProcess, terminateProcess } from "./process-utils.mjs";

function envMs(env, name, unitMs, fallback) {
    const value = Number(env[name]);
    return Number.isFinite(value) && value > 0 ? value * unitMs : fallback;
}

export function lifecycleConfigFromEnv(env = process.env) {
    return {
        // Devices this extension booted shut down this long after the last agent action or canvas
        // close (matches Claude Code Desktop's 10 minutes after detach).
        idleMs: envMs(env, "IOS_SIMULATOR_IDLE_MINUTES", 60_000, 10 * 60_000),
        // An open canvas nobody is watching or using stops holding the device after this long.
        unattendedMs: envMs(env, "IOS_SIMULATOR_UNATTENDED_MINUTES", 60_000, 60 * 60_000),
        // After an unexpected exit, wait this long for a reloaded extension in the same session
        // to pick its devices back up before shutting them down.
        crashGraceMs: envMs(env, "IOS_SIMULATOR_REAP_GRACE_SECONDS", 1_000, 45_000),
        sessionEndedGraceMs: 5_000,
        tickMs: envMs(env, "IOS_SIMULATOR_TICK_SECONDS", 1_000, 60_000),
        activityFlushMs: 20_000,
    };
}

/**
 * Owns this extension process's share of simulator lifecycle: which devices this Copilot
 * session holds, which ones it booted, its helper processes, and the detached watchdog that
 * cleans up if this process dies without warning.
 */
export class Lifecycle {
    constructor({ ledger, sessionId = null, workspacePath = null, log = () => {}, config = lifecycleConfigFromEnv(), deps }) {
        this.ledger = ledger;
        this.sessionId = sessionId;
        this.workspacePath = workspacePath;
        this.log = log;
        this.config = config;
        this.deps = deps;
        this.ownerId = randomUUID();
        this.startTime = null;
        this.hostPid = null;
        this.hostStartTime = null;
        this.claims = new Map();
        this.children = new Map();
        this.watchdog = null;
        this.watchdogPromise = null;
        this.snapshot = null;
        this.timer = null;
        this.flushTimer = null;
        this.lastTickAt = Date.now();
        this.ticking = null;
        this.ended = false;
        this.listeners = new Set();
    }

    onDeviceShutdown(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    ownerRecord(now = Date.now()) {
        return {
            pid: process.pid,
            startTime: this.startTime,
            hostPid: this.hostPid,
            hostStartTime: this.hostStartTime,
            sessionId: this.sessionId,
            workspacePath: this.workspacePath,
            registeredAt: now,
            heartbeatAt: now,
            endReason: null,
            deadSince: null,
            watchdogPid: this.watchdog?.pid ?? null,
        };
    }

    async start() {
        this.startTime = processStartTime(process.pid);
        // The Copilot runtime that launched us. If it is gone as well when we die, the app quit.
        this.hostPid = Number(process.env.COPILOT_EXTENSION_PARENT_PID) || process.ppid;
        this.hostStartTime = processStartTime(this.hostPid);
        await this.ledger.update((ledger) => {
            ledger.owners[this.ownerId] = this.ownerRecord();
            this.snapshot = structuredClone(ledger);
        });
        this.installExitHooks();
        this.timer = setInterval(() => {
            void this.tick().catch((error) => this.log(`Simulator lifecycle check failed: ${error.message}`));
        }, this.config.tickMs);
        this.timer.unref?.();
        // Reconcile leftovers from crashed processes without delaying extension startup.
        this.startupTick = this.tick({ reason: "startup" }).catch((error) => this.log(`Simulator startup reconcile failed: ${error.message}`));
    }

    /**
     * Cheap check run before a periodic tick: sessions that never touched a simulator should not
     * pay for `simctl list` and `ps` every minute.
     */
    async needsReconcile() {
        if ([...this.claims.values()].some((claim) => claim.dirty) || this.claims.size > 0) {
            return true;
        }
        const ledger = await this.ledger.read();
        if (Object.keys(ledger.devices).length > 0 || Object.keys(ledger.children).length > 0) {
            return true;
        }
        return Object.values(ledger.owners).some((owner) => !isPidAlive(owner.pid));
    }

    installExitHooks() {
        process.on("exit", () => this.syncExitCleanup());
        for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
            process.once(signal, () => {
                const deadline = setTimeout(() => process.exit(0), 3_000);
                deadline.unref?.();
                void this.markEnding("signal")
                    .catch(() => {})
                    .finally(() => process.exit(0));
            });
        }
    }

    /**
     * Synchronous last resort (process exit, including parent loss): stop helper processes this
     * process started. Simulators are left to the watchdog, which applies the reload grace period.
     */
    syncExitCleanup() {
        this.ledger.releaseLockSync?.();
        for (const { meta } of this.children.values()) {
            signalProcess(meta.pid, meta.signal ?? "SIGTERM", { group: Boolean(meta.group) });
        }
    }

    async markEnding(reason) {
        clearInterval(this.timer);
        this.flushClaimsNow();
        await this.ledger.update(
            (ledger) => {
                const owner = ledger.owners[this.ownerId];
                if (owner && owner.endReason !== "session-shutdown") {
                    owner.endReason = reason;
                }
                this.applyClaims(ledger, Date.now());
            },
            { timeoutMs: 2_000 },
        );
    }

    /**
     * The Copilot session ended (archived, deleted or the app quit): release everything this
     * session held and shut down the simulators it is responsible for that no other session uses.
     */
    async endSession() {
        if (this.ended) {
            return;
        }
        this.ended = true;
        for (const claim of this.claims.values()) {
            claim.canvases = 0;
            claim.agent = false;
            claim.dirty = true;
        }
        await this.ledger.update((ledger) => {
            const owner = ledger.owners[this.ownerId];
            if (owner) {
                owner.endReason = "session-shutdown";
            }
            this.applyClaims(ledger, Date.now());
            // Responsibility stays with this owner, so if this process dies before the shutdown
            // below finishes, its watchdog still finds these devices and finishes the job.
            for (const device of Object.values(ledger.devices)) {
                if (device.bootedByExtension && device.responsibleOwnerId === this.ownerId) {
                    device.releaseNow = "session-ended";
                }
            }
        });
        await this.tick({ reason: "session-end", excludeSelf: true });
    }

    claimFor(udid) {
        let claim = this.claims.get(udid);
        if (!claim) {
            claim = { canvases: 0, agent: false, lastActivityAt: Date.now(), dirty: true };
            this.claims.set(udid, claim);
        }
        return claim;
    }

    async claimCanvas(udid) {
        const claim = this.claimFor(udid);
        claim.canvases += 1;
        claim.lastActivityAt = Date.now();
        claim.dirty = true;
        await this.flushClaims();
    }

    async releaseCanvas(udid) {
        const claim = this.claims.get(udid);
        if (!claim) {
            return;
        }
        claim.canvases = Math.max(0, claim.canvases - 1);
        claim.lastActivityAt = Date.now();
        claim.dirty = true;
        await this.flushClaims();
    }

    async claimAgent(udid) {
        const claim = this.claimFor(udid);
        const changed = !claim.agent;
        claim.agent = true;
        claim.lastActivityAt = Date.now();
        claim.dirty = true;
        if (changed) {
            await this.flushClaims();
        } else {
            this.scheduleFlush();
        }
    }

    async releaseAgent(udid) {
        const claim = this.claims.get(udid);
        if (!claim) {
            return;
        }
        claim.agent = false;
        claim.lastActivityAt = Date.now();
        claim.dirty = true;
        await this.flushClaims();
    }

    activity(udid) {
        const claim = this.claims.get(udid);
        if (!claim) {
            return;
        }
        claim.lastActivityAt = Date.now();
        claim.dirty = true;
        this.scheduleFlush();
    }

    scheduleFlush() {
        if (this.flushTimer) {
            return;
        }
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            void this.flushClaims().catch((error) => this.log(`Simulator claim update failed: ${error.message}`));
        }, this.config.activityFlushMs);
        this.flushTimer.unref?.();
    }

    flushClaimsNow() {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
    }

    async flushClaims() {
        this.flushClaimsNow();
        if (![...this.claims.values()].some((claim) => claim.dirty)) {
            return;
        }
        await this.ledger.update((ledger) => {
            this.applyClaims(ledger, Date.now());
            this.snapshot = structuredClone(ledger);
        });
        void this.ensureWatchdog();
    }

    applyClaims(ledger, now) {
        for (const [udid, claim] of this.claims) {
            if (!claim.dirty) {
                continue;
            }
            claim.dirty = false;
            const device = ensureDevice(ledger, udid);
            if (claim.canvases > 0 || claim.agent) {
                device.claims[this.ownerId] = {
                    canvases: claim.canvases,
                    agent: claim.agent,
                    lastActivityAt: claim.lastActivityAt,
                };
                device.responsibleOwnerId = this.ownerId;
                device.releaseNow = null;
            } else {
                delete device.claims[this.ownerId];
                device.lastActivityAt = Math.max(device.lastActivityAt ?? 0, claim.lastActivityAt, now);
                this.claims.delete(udid);
            }
        }
        const owner = ledger.owners[this.ownerId];
        if (owner) {
            owner.heartbeatAt = now;
        } else if (!this.ended) {
            ledger.owners[this.ownerId] = this.ownerRecord(now);
        }
    }

    /**
     * Records that this process is about to boot `udid`. Written before `simctl boot` so a crash
     * mid-boot still leaves a record the watchdog or the next extension start can act on.
     * Returns false when the device is already running (it then stays externally owned).
     */
    async recordBootIntent(udid) {
        const recorded = await this.ledger.update((ledger) => {
            const device = ensureDevice(ledger, udid);
            if (device.bootedByExtension && device.bootState === "booting") {
                device.responsibleOwnerId = this.ownerId;
                return true;
            }
            device.bootedByExtension = true;
            device.bootState = "booting";
            device.bootOwnerId = this.ownerId;
            device.responsibleOwnerId = this.ownerId;
            device.bootedAt = Date.now();
            device.lastActivityAt = Date.now();
            device.identity = null;
            device.releaseNow = null;
            this.snapshot = structuredClone(ledger);
            return true;
        });
        // Started alongside the boot rather than before it: the first start may build the helper.
        void this.ensureWatchdog();
        return recorded;
    }

    async confirmBoot(udid) {
        const identity = await this.deps.launchdSimIdentity(udid).catch(() => null);
        await this.ledger.update((ledger) => {
            const device = ledger.devices[udid];
            if (device?.bootedByExtension) {
                device.bootState = "booted";
                device.identity = identity;
                device.lastActivityAt = Date.now();
            }
            this.snapshot = structuredClone(ledger);
        });
    }

    /**
     * Forgets ownership of a device that has been shut down (by us, by the user, or after a
     * failed boot) so a later boot by someone else is never mistaken for ours.
     */
    async forgetBoot(udid) {
        await this.ledger.update((ledger) => {
            const device = ledger.devices[udid];
            if (!device) {
                return;
            }
            device.bootedByExtension = false;
            device.bootState = null;
            device.identity = null;
            device.releaseNow = null;
            if (Object.keys(device.claims ?? {}).length === 0) {
                delete ledger.devices[udid];
            }
            this.snapshot = structuredClone(ledger);
        });
    }

    isBootedByExtension(udid) {
        return Boolean(this.snapshot?.devices?.[udid]?.bootedByExtension);
    }

    describeDevice(udid) {
        const device = this.snapshot?.devices?.[udid];
        if (!device) {
            return { bootedByExtension: false, otherSessions: 0 };
        }
        const owners = this.snapshot.owners ?? {};
        const otherSessions = new Set(
            Object.keys(device.claims ?? {})
                .filter((ownerId) => ownerId !== this.ownerId)
                .map((ownerId) => owners[ownerId]?.sessionId ?? ownerId),
        );
        otherSessions.delete(this.sessionId);
        return { bootedByExtension: Boolean(device.bootedByExtension), otherSessions: otherSessions.size };
    }

    /**
     * Tracks a helper process for exit cleanup. `persist` also records it in the ledger so the
     * watchdog can stop it after a crash; helpers that exit on their own when we die (the Swift
     * bridge and stream processes watch their parent) skip that.
     */
    registerChild(child, { kind, udid = null, signal = "SIGTERM", group = false, persist = true }) {
        if (!child?.pid) {
            return;
        }
        const meta = { pid: child.pid, startTime: persist ? processStartTime(child.pid) : null, ownerId: this.ownerId, kind, udid, signal, group };
        this.children.set(child.pid, { child, meta });
        child.once("exit", () => {
            this.children.delete(child.pid);
            if (persist) {
                void this.ledger
                    .update((ledger) => {
                        delete ledger.children[String(meta.pid)];
                    })
                    .catch(() => {});
            }
        });
        if (!persist) {
            return;
        }
        void this.ledger
            .update((ledger) => {
                if (this.children.has(meta.pid)) {
                    ledger.children[String(meta.pid)] = meta;
                }
            })
            .catch((error) => this.log(`Could not record simulator helper process: ${error.message}`));
        void this.ensureWatchdog();
    }

    hasResources() {
        if (this.claims.size > 0 || [...this.children.values()].some(({ meta }) => meta.startTime)) {
            return true;
        }
        return Object.values(this.snapshot?.devices ?? {}).some(
            (device) => device.bootedByExtension && device.responsibleOwnerId === this.ownerId,
        );
    }

    async ensureWatchdog() {
        if (this.ended || !this.deps.spawnWatchdog) {
            return;
        }
        // Cheap check; each lifecycle tick verifies the watchdog's start time against `ps`.
        if (this.watchdog && isPidAlive(this.watchdog.pid)) {
            return;
        }
        if (!this.hasResources()) {
            return;
        }
        this.watchdogPromise ??= (async () => {
            try {
                const child = await this.deps.spawnWatchdog({
                    ownerId: this.ownerId,
                    ownerPid: process.pid,
                    ownerStartTime: this.startTime,
                    stateDir: this.ledger.dir,
                });
                if (!child?.pid) {
                    return;
                }
                this.watchdog = { pid: child.pid, startTime: processStartTime(child.pid) };
                await this.ledger.update((ledger) => {
                    if (ledger.owners[this.ownerId]) {
                        ledger.owners[this.ownerId].watchdogPid = child.pid;
                    }
                });
            } catch (error) {
                this.log(`Simulator watchdog unavailable; cleanup will run on the next extension start: ${error.message}`);
            } finally {
                this.watchdogPromise = null;
            }
        })();
        await this.watchdogPromise;
    }

    async observe() {
        const [devices, rows] = await Promise.all([this.deps.listDevices(), this.deps.listProcesses()]);
        const observed = {};
        for (const device of devices) {
            const launchd = device.state === "Booted" ? findLaunchdSim(rows, device.udid) : null;
            observed[device.udid] = {
                state: device.state,
                launchd: launchd ? { pid: launchd.pid, startTime: launchd.startTime } : null,
            };
        }
        return { observed, rows };
    }

    tick(options = {}) {
        // Ticks never overlap; a session-end tick waits for a running periodic one.
        const run = async () => await this.runTick(options);
        this.ticking = (this.ticking ?? Promise.resolve()).then(run, run);
        return this.ticking;
    }

    async runTick({ reason = "periodic", excludeSelf = this.ended } = {}) {
        if (reason === "periodic" && !(await this.needsReconcile())) {
            this.lastTickAt = Date.now();
            return { selected: [], reapedChildren: 0, skipped: true };
        }
        const now = Date.now();
        const slept = reason === "periodic" && now - this.lastTickAt > this.config.tickMs * 2 + 30_000;
        this.lastTickAt = now;
        if (slept) {
            // The Mac was asleep: time passed without anyone being able to use the device.
            for (const claim of this.claims.values()) {
                claim.lastActivityAt = now;
                claim.dirty = true;
            }
        }

        const { observed, rows } = await this.observe();
        // One `ps` snapshot answers every liveness question in this tick.
        const startTimes = new Map(rows.map((row) => [row.pid, row.startTime]));
        const sameProcess = (pid, startTime) =>
            startTimes.has(pid) && (!startTime || startTimes.get(pid) === startTime);
        const isOwnerAlive = (owner) =>
            (owner.pid === process.pid && owner.startTime === this.startTime) || sameProcess(owner.pid, owner.startTime);
        if (this.watchdog && !sameProcess(this.watchdog.pid, this.watchdog.startTime)) {
            this.watchdog = null;
        }

        const { selected, children } = await this.ledger.update((ledger) => {
            this.applyClaims(ledger, now);
            const { live, dead } = classifyOwners(ledger, { now, isOwnerAlive });
            const reaped = reapDeadOwners(ledger, {
                now,
                live,
                dead,
                sessionEndedGraceMs: this.config.sessionEndedGraceMs,
                crashGraceMs: this.config.crashGraceMs,
                isHostAlive: (owner) => sameProcess(owner.hostPid, owner.hostStartTime),
            });
            for (const { ownerId, successorId } of reaped.reaped) {
                this.log(`Released simulator claims of ended extension ${ownerId.slice(0, 8)}${successorId ? " to this session" : ""}.`);
            }
            pruneDevices(ledger, observed);
            if (excludeSelf) {
                live.delete(this.ownerId);
            }
            const selected = selectDevicesToShutdown(ledger, {
                now,
                live,
                idleMs: this.config.idleMs,
                unattendedMs: this.config.unattendedMs,
                reaperId: this.ownerId,
                includeIdle: !slept,
            });
            this.snapshot = structuredClone(ledger);
            return { selected, children: reaped.children };
        });

        await Promise.allSettled(
            children.map((child) =>
                terminateProcess(child.pid, {
                    startTime: child.startTime,
                    signal: child.signal ?? "SIGTERM",
                    group: Boolean(child.group),
                    graceMs: child.kind === "recorder" ? 10_000 : 3_000,
                }),
            ),
        );
        for (const target of selected) {
            await this.shutdownSelected(target);
        }
        if (!excludeSelf) {
            await this.ensureWatchdog();
        }
        return { selected, reapedChildren: children.length };
    }

    async shutdownSelected({ udid, identity, reason }) {
        this.log(`Shutting down simulator ${udid} (${reason}); it was booted by the iOS Simulator extension.`);
        try {
            await this.deps.forceShutdownDevice(udid, { identity });
            await this.ledger.update((ledger) => {
                const device = ledger.devices[udid];
                if (device?.bootState === "reaping") {
                    device.bootedByExtension = false;
                    device.bootState = null;
                    device.identity = null;
                    device.releaseNow = null;
                    if (Object.keys(device.claims ?? {}).length === 0) {
                        delete ledger.devices[udid];
                    }
                }
                this.snapshot = structuredClone(ledger);
            });
            for (const listener of this.listeners) {
                listener({ udid, reason });
            }
        } catch (error) {
            this.log(`Failed to shut down simulator ${udid}: ${error.message}`);
            await this.ledger
                .update((ledger) => {
                    const device = ledger.devices[udid];
                    if (device?.bootState === "reaping" && device.reapingBy === this.ownerId) {
                        device.bootState = "booted";
                    }
                })
                .catch(() => {});
        }
    }

    /**
     * Spawns the detached watchdog process that outlives this one. It must not share our process
     * group, stdio or lifetime.
     */
    static spawnDetached(executable, args) {
        const child = spawn(executable, args, { detached: true, stdio: "ignore" });
        child.unref();
        return child;
    }
}
