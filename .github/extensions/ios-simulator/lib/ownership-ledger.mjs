import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError } from "./errors.mjs";
import { isPidAlive, sleep } from "./process-utils.mjs";

export const LEDGER_VERSION = 1;
const LOCK_STALE_MS = 30_000;
const REAPING_STALE_MS = 3 * 60_000;

export function defaultStateDir() {
    if (process.env.IOS_SIMULATOR_STATE_DIR) {
        return process.env.IOS_SIMULATOR_STATE_DIR;
    }
    const copilotHome = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
    return path.join(copilotHome, "extensions", "ios-simulator", "artifacts");
}

export function emptyLedger() {
    return { version: LEDGER_VERSION, owners: {}, devices: {}, children: {} };
}

export function normalizeLedger(raw) {
    const ledger = emptyLedger();
    if (!raw || typeof raw !== "object" || raw.version !== LEDGER_VERSION) {
        return ledger;
    }
    for (const key of ["owners", "devices", "children"]) {
        if (raw[key] && typeof raw[key] === "object") {
            ledger[key] = raw[key];
        }
    }
    for (const device of Object.values(ledger.devices)) {
        device.claims ??= {};
    }
    return ledger;
}

/**
 * The ledger is the shared record of which simulators this extension booted and which Copilot
 * sessions are using them. Every extension process (one per session) and every detached
 * watchdog reads and writes it under a directory lock, so ownership survives reloads and crashes.
 */
export class OwnershipLedger {
    constructor({ dir = defaultStateDir() } = {}) {
        this.dir = dir;
        this.file = path.join(dir, "ledger.json");
        this.lockDir = path.join(dir, "ledger.lock");
        this.heldToken = null;
    }

    async read() {
        try {
            return normalizeLedger(JSON.parse(await readFile(this.file, "utf8")));
        } catch (error) {
            if (error?.code === "ENOENT") {
                return emptyLedger();
            }
            if (error instanceof SyntaxError) {
                await rename(this.file, `${this.file}.corrupt-${Date.now()}`).catch(() => {});
                return emptyLedger();
            }
            throw error;
        }
    }

    async write(ledger) {
        await mkdir(this.dir, { recursive: true });
        const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(temp, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
        await rename(temp, this.file);
    }

    async acquireLock(timeoutMs) {
        await mkdir(this.dir, { recursive: true });
        const deadline = Date.now() + timeoutMs;
        const ownerFile = path.join(this.lockDir, "owner");
        while (true) {
            try {
                await mkdir(this.lockDir);
                const token = `${process.pid}:${randomUUID()}`;
                await writeFile(ownerFile, `${token}\n`, "utf8").catch(() => {});
                this.heldToken = token;
                return;
            } catch (error) {
                if (error?.code !== "EEXIST") {
                    throw error;
                }
            }
            const stale = await this.staleLockToken();
            if (stale !== undefined) {
                await this.breakStaleLock(stale);
                continue;
            }
            if (Date.now() > deadline) {
                throw new AppError("ledger_locked", `Timed out waiting for the simulator ownership ledger lock at ${this.lockDir}.`, 503);
            }
            await sleep(25 + Math.floor(Math.random() * 50));
        }
    }

    /**
     * Returns the owner token of a lock whose holder is dead (null if it never wrote one), or
     * undefined when the lock is live.
     */
    async staleLockToken() {
        let info;
        try {
            info = await stat(this.lockDir);
        } catch {
            return undefined;
        }
        const token = await readFile(path.join(this.lockDir, "owner"), "utf8")
            .then((text) => text.trim())
            .catch(() => null);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            return token;
        }
        if (!token) {
            // The holder may not have written its token yet; only age can declare it stale.
            return undefined;
        }
        const holder = Number.parseInt(token, 10);
        return Number.isSafeInteger(holder) && holder > 0 && !isPidAlive(holder) ? token : undefined;
    }

    /**
     * Moves the stale lock aside atomically, so two waiters can never both break it, and only
     * deletes it if it is still the lock that was found stale. If another waiter broke it and a
     * live process re-took it in between, the live lock is put back.
     */
    async breakStaleLock(staleToken) {
        const tombstone = `${this.lockDir}.broken-${process.pid}-${randomUUID()}`;
        try {
            await rename(this.lockDir, tombstone);
        } catch {
            return;
        }
        const moved = await readFile(path.join(tombstone, "owner"), "utf8")
            .then((text) => text.trim())
            .catch(() => null);
        if (moved === staleToken) {
            await rm(tombstone, { recursive: true, force: true });
            return;
        }
        await rename(tombstone, this.lockDir).catch(() => rm(tombstone, { recursive: true, force: true }));
    }

    async releaseLock() {
        const token = this.heldToken;
        this.heldToken = null;
        const current = await readFile(path.join(this.lockDir, "owner"), "utf8")
            .then((text) => text.trim())
            .catch(() => null);
        if (token && current === token) {
            await rm(this.lockDir, { recursive: true, force: true });
        }
    }

    /**
     * For process exit: drop the lock if this process holds it, so others need not wait for it
     * to go stale.
     */
    releaseLockSync() {
        if (!this.heldToken) {
            return;
        }
        try {
            if (readFileSync(path.join(this.lockDir, "owner"), "utf8").trim() === this.heldToken) {
                rmSync(this.lockDir, { recursive: true, force: true });
            }
        } catch {
            // Already gone.
        }
        this.heldToken = null;
    }

    /**
     * Runs `fn(ledger)` under the lock and persists the ledger if `fn` changed it. Keep `fn`
     * short and free of simctl calls: the lock is shared by every Copilot session.
     */
    async update(fn, { timeoutMs = 15_000 } = {}) {
        await this.acquireLock(timeoutMs);
        try {
            const ledger = await this.read();
            const before = JSON.stringify(ledger);
            const result = await fn(ledger);
            if (JSON.stringify(ledger) !== before) {
                await this.write(ledger);
            }
            return result;
        } finally {
            await this.releaseLock();
        }
    }
}

function claimHolds(claim, now, { idleMs, unattendedMs }) {
    const lastActivityAt = claim.lastActivityAt ?? 0;
    if ((claim.canvases ?? 0) > 0 && now - lastActivityAt < unattendedMs) {
        return true;
    }
    return now - lastActivityAt < idleMs;
}

function liveClaimOwners(device, liveOwners) {
    return Object.keys(device.claims ?? {}).filter((ownerId) => liveOwners.has(ownerId));
}

function lastActivity(device) {
    let latest = device.lastActivityAt ?? device.bootedAt ?? 0;
    for (const claim of Object.values(device.claims ?? {})) {
        latest = Math.max(latest, claim.lastActivityAt ?? 0, claim.releasedAt ?? 0);
    }
    return latest;
}

/**
 * A reap is abandoned when the process doing it is gone (an extension owner id that is no
 * longer live, or a `watchdog-<pid>` that exited) or it has taken implausibly long.
 */
export function reapingIsStale(device, now, live, reaperId = null) {
    if (device.bootState !== "reaping") {
        return false;
    }
    if (now - (device.reapingSince ?? 0) > REAPING_STALE_MS) {
        return true;
    }
    const reaper = device.reapingBy;
    if (!reaper || reaper === reaperId) {
        return false;
    }
    const watchdog = /^watchdog-(\d+)$/.exec(reaper);
    return watchdog ? !isPidAlive(Number(watchdog[1])) : !live.has(reaper);
}

/**
 * Splits owners into live and dead. Newly-dead owners get `deadSince` so every observer applies
 * the same grace period before reaping them.
 */
export function classifyOwners(ledger, { now, isOwnerAlive }) {
    const live = new Set();
    const dead = new Set();
    for (const [ownerId, owner] of Object.entries(ledger.owners)) {
        if (isOwnerAlive(owner)) {
            live.add(ownerId);
            owner.deadSince = null;
        } else {
            dead.add(ownerId);
            owner.deadSince ??= now;
        }
    }
    return { live, dead };
}

export const HOST_EXITED_GRACE_MS = 15_000;

/**
 * Why an owner ended, which decides what happens to the simulators it was responsible for:
 * - "session-ended": the Copilot session ended (archived, deleted). Shut them down.
 * - "host-exited": the Copilot runtime hosting the extension is gone too (the app quit). Shut
 *   them down.
 * - "extension-exited": only the extension process died (crash, kill, reload). Leave them to a
 *   reloaded extension in the same session, else to the idle timeout.
 */
export function ownerEndKind(owner, isHostAlive) {
    if (owner?.endReason === "session-shutdown") {
        return "session-ended";
    }
    if (owner?.hostPid && isHostAlive && !isHostAlive(owner)) {
        return "host-exited";
    }
    return "extension-exited";
}

export function reapGraceMs(kind, { sessionEndedGraceMs, crashGraceMs }) {
    if (kind === "session-ended") {
        return sessionEndedGraceMs;
    }
    return kind === "host-exited" ? HOST_EXITED_GRACE_MS : crashGraceMs;
}

/**
 * Removes owners that have been dead for longer than their grace period. A dead owner's claims
 * pass to a live owner in the same Copilot session (an extension reload), otherwise they are
 * dropped. Returns the dead owners' child processes, which the caller must stop.
 */
export function reapDeadOwners(ledger, { now, live, dead, sessionEndedGraceMs, crashGraceMs, isHostAlive = null }) {
    const reaped = [];
    const children = [];
    for (const ownerId of dead) {
        const owner = ledger.owners[ownerId];
        const kind = ownerEndKind(owner, isHostAlive);
        if (now - (owner.deadSince ?? now) < reapGraceMs(kind, { sessionEndedGraceMs, crashGraceMs })) {
            continue;
        }
        const successorId =
            [...live].find((liveId) => owner.sessionId && ledger.owners[liveId]?.sessionId === owner.sessionId) ?? null;
        for (const device of Object.values(ledger.devices)) {
            const claim = device.claims?.[ownerId];
            if (claim) {
                device.lastActivityAt = Math.max(device.lastActivityAt ?? 0, claim.lastActivityAt ?? 0);
                if (successorId) {
                    // Open canvases re-claim on their own when the successor rehydrates them, so
                    // only the agent's hold and the activity time carry over.
                    const target = (device.claims[successorId] ??= { canvases: 0, agent: false, lastActivityAt: 0 });
                    target.agent = Boolean(target.agent || claim.agent);
                    target.lastActivityAt = Math.max(target.lastActivityAt ?? 0, claim.lastActivityAt ?? 0);
                }
                delete device.claims[ownerId];
            }
            if (device.responsibleOwnerId === ownerId) {
                device.responsibleOwnerId = successorId;
                if (!successorId && kind !== "extension-exited") {
                    device.releaseNow = kind;
                }
            }
        }
        for (const [key, child] of Object.entries(ledger.children)) {
            if (child.ownerId === ownerId) {
                children.push(child);
                delete ledger.children[key];
            }
        }
        delete ledger.owners[ownerId];
        reaped.push({ ownerId, successorId });
    }
    return { reaped, children };
}

/**
 * Reconciles device entries with what CoreSimulator reports. Entries for devices that are no
 * longer running, or that were rebooted by someone else (different launchd_sim), stop being ours.
 */
export function pruneDevices(ledger, observed) {
    const dropped = [];
    for (const [udid, device] of Object.entries(ledger.devices)) {
        const seen = observed[udid];
        const hasClaims = Object.keys(device.claims ?? {}).length > 0;
        if (!device.bootedByExtension) {
            if (!hasClaims) {
                delete ledger.devices[udid];
            }
            continue;
        }
        if (device.bootState === "booting") {
            continue;
        }
        if (!device.identity && device.bootState === "booted" && seen?.launchd) {
            device.identity = seen.launchd;
        }
        const notRunning = !seen || seen.state === "Shutdown";
        const rebootedElsewhere =
            device.identity && seen?.launchd && (seen.launchd.pid !== device.identity.pid || seen.launchd.startTime !== device.identity.startTime);
        if (notRunning || rebootedElsewhere) {
            dropped.push({ udid, reason: notRunning ? "not-running" : "rebooted-elsewhere" });
            if (hasClaims) {
                device.bootedByExtension = false;
                device.bootState = null;
                device.identity = null;
            } else {
                delete ledger.devices[udid];
            }
        }
    }
    return dropped;
}

/**
 * Devices this extension booted that nobody needs any more: no live session holds them, and
 * either the session responsible for them is gone or they have been idle past the timeout.
 * Marks them `reaping` so concurrent observers do not shut them down twice.
 */
export function selectDevicesToShutdown(ledger, { now, live, idleMs, unattendedMs, reaperId, includeIdle = true }) {
    const selected = [];
    for (const [udid, device] of Object.entries(ledger.devices)) {
        if (!device.bootedByExtension) {
            continue;
        }
        if (device.bootState === "reaping" && !reapingIsStale(device, now, live, reaperId)) {
            continue;
        }
        const responsibleLive = device.responsibleOwnerId && live.has(device.responsibleOwnerId);
        if (device.bootState === "booting" && responsibleLive) {
            continue;
        }
        const claimants = liveClaimOwners(device, live);
        const held = claimants.some((ownerId) => claimHolds(device.claims[ownerId], now, { idleMs, unattendedMs }));
        if (held) {
            continue;
        }
        let reason = null;
        if (claimants.length === 0 && !responsibleLive && device.releaseNow) {
            reason = device.releaseNow;
        } else if (includeIdle && now - lastActivity(device) >= idleMs) {
            reason = claimants.length > 0 ? "unattended" : "idle";
        }
        if (!reason) {
            continue;
        }
        device.bootState = "reaping";
        device.reapingBy = reaperId;
        device.reapingSince = now;
        selected.push({ udid, identity: device.identity ?? null, reason });
    }
    return selected;
}

export function ensureDevice(ledger, udid) {
    const device = (ledger.devices[udid] ??= {
        bootedByExtension: false,
        bootState: null,
        claims: {},
    });
    device.claims ??= {};
    return device;
}
