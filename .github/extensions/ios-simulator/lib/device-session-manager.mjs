import { AppError } from "./errors.mjs";
import { normalizeRuntime, deviceFamily, KEYBOARD_MODES } from "./device-model.mjs";
import { DeviceRegistry } from "./device-registry.mjs";
import { InputDispatcher } from "./input-dispatcher.mjs";
import { NativeBridge } from "./native-bridge.mjs";
import { ScreenService } from "./screen-service.mjs";
import * as simctl from "./simctl.mjs";
import { VideoRecordingService } from "./video-recording-service.mjs";

export const AGENT_TOOL_OWNER = "copilot-agent-tool";
const AGENT_LEASE_TTL_SECONDS = 60;
const AGENT_LEASE_IDLE_RELEASE_MS = 8_000;
const USER_TAKEOVER_WINDOW_MS = 60_000;

export class DeviceSessionManager {
    constructor({ nativeRoot, simctlApi = simctl } = {}) {
        this.simctl = simctlApi;
        this.state = new DeviceRegistry();
        this.artifactsRoot = null;
        this.lifecycle = null;
        this.keyboardSynchronized = new Set();
        this.manualInputStops = new Map();
        this.deviceLocks = new Map();
        this.agentLeaseTimers = new Map();
        this.agentQueues = new Map();
        this.userTookControlAt = new Map();
        this.nativeBridge = nativeRoot ? new NativeBridge({ nativeRoot }) : null;
        this.screen = new ScreenService({
            state: this.state,
            nativeBridge: this.nativeBridge,
            artifactsRoot: () => this.artifactsRoot,
            ensureBooted: (udid) => this.ensureBooted(udid),
            simctlApi: this.simctl,
        });
        this.video = new VideoRecordingService({
            state: this.state,
            artifactsRoot: () => this.artifactsRoot,
            ensureBooted: (udid) => this.ensureBooted(udid),
            registerChild: (child, meta) => this.lifecycle?.registerChild(child, meta),
        });
        this.input = new InputDispatcher({
            state: this.state,
            nativeBridge: this.nativeBridge,
            ensureBooted: (udid) => this.ensureBooted(udid),
            screenSize: (udid) => this.screen.screenSize(udid),
            pasteText: (udid, text) => this.pasteText(udid, text),
        });
    }

    setArtifactsRoot(artifactsRoot) {
        this.artifactsRoot = artifactsRoot;
    }

    setLifecycle(lifecycle) {
        this.lifecycle = lifecycle;
        this.nativeBridge?.setChildRegistrar((child, meta) => lifecycle.registerChild(child, meta));
        lifecycle.onDeviceShutdown(({ udid }) => {
            void this.handleDeviceStopped(udid).catch(() => {});
        });
    }

    async handleDeviceStopped(udid) {
        this.keyboardSynchronized.delete(udid);
        await this.video.stopForDevice(udid, "device-shutdown");
        await this.refreshDevices().catch(() => {});
        if (this.state.devices.has(udid)) {
            this.state.notify(udid);
        }
    }

    /**
     * Serializes lifecycle operations (boot, shutdown, restart) per device. Two sessions racing
     * to boot the same device are additionally reconciled by simctl's own state checks.
     */
    async withDeviceLock(udid, fn) {
        const previous = this.deviceLocks.get(udid) ?? Promise.resolve();
        const run = previous.catch(() => {}).then(fn);
        const tail = run.catch(() => {});
        this.deviceLocks.set(udid, tail);
        try {
            return await run;
        } finally {
            if (this.deviceLocks.get(udid) === tail) {
                this.deviceLocks.delete(udid);
            }
        }
    }

    subscribe(udid, handler) {
        return this.state.subscribe(udid, handler);
    }

    snapshot(udid) {
        return this.state.snapshot(udid);
    }

    getCachedDeviceState(udid) {
        return this.state.snapshot(udid);
    }

    attachInstance(udid, instanceId) {
        this.state.attachInstance(udid, instanceId);
        void this.lifecycle?.claimCanvas(udid).catch(() => {});
    }

    detachInstance(udid, instanceId) {
        const device = this.state.devices.get(udid);
        const wasAttached = device?.instanceIds.has(instanceId);
        this.state.detachInstance(udid, instanceId);
        if (wasAttached) {
            void this.lifecycle?.releaseCanvas(udid).catch(() => {});
        }
    }

    activity(udid) {
        if (udid) {
            this.lifecycle?.activity(udid);
        }
    }

    registerManualInputStop(udid, handler) {
        let handlers = this.manualInputStops.get(udid);
        if (!handlers) {
            handlers = new Set();
            this.manualInputStops.set(udid, handlers);
        }
        handlers.add(handler);
        return () => {
            handlers.delete(handler);
            if (handlers.size === 0) {
                this.manualInputStops.delete(udid);
            }
        };
    }

    async stopManualInput(udid) {
        const handlers = Array.from(this.manualInputStops.get(udid) ?? []);
        await Promise.all(handlers.map((handler) => handler()));
    }

    assertNoActiveLease(udid) {
        this.state.assertNoActiveLease(udid);
    }

    hasActiveLease(udid) {
        return this.state.hasActiveLease(udid);
    }

    async acquireLease(input) {
        await this.refreshDevices();
        this.state.reserveLease(input);
        try {
            await this.stopManualInput(input.udid);
            return this.state.acquireLease(input);
        } catch (error) {
            this.state.cancelLeaseReservation(input.udid, input.ownerInstanceId);
            throw error;
        }
    }

    async renewLease(input) {
        return this.state.renewLease(input);
    }

    async releaseLease(input) {
        return this.state.releaseLease(input);
    }

    async revokeLease(udid) {
        this.userTookControlAt.set(udid, Date.now());
        clearTimeout(this.agentLeaseTimers.get(udid));
        this.agentLeaseTimers.delete(udid);
        return this.state.revokeLease(udid);
    }

    async withLeaseOperation(input, fn) {
        this.activity(input.udid);
        return await this.state.withLeaseOperation(input, fn);
    }

    /**
     * Runs an agent tool input under a short, automatically managed control lease, so the canvas
     * shows what the agent is doing and manual input cannot interleave with it. Respects a user
     * who just took control back.
     */
    async withAgentControl(udid, operation, fn) {
        // Agent tool calls can arrive in parallel; inputs to one device run one at a time.
        const previous = this.agentQueues.get(udid) ?? Promise.resolve();
        const run = previous.catch(() => {}).then(() => this.runAgentControl(udid, operation, fn));
        const tail = run.catch(() => {});
        this.agentQueues.set(udid, tail);
        try {
            return await run;
        } finally {
            if (this.agentQueues.get(udid) === tail) {
                this.agentQueues.delete(udid);
            }
        }
    }

    async runAgentControl(udid, operation, fn) {
        const tookControlAt = this.userTookControlAt.get(udid);
        if (tookControlAt && Date.now() - tookControlAt < USER_TAKEOVER_WINDOW_MS) {
            const seconds = Math.round((Date.now() - tookControlAt) / 1000);
            throw new AppError(
                "user_took_control",
                `The user took back control of this simulator ${seconds}s ago. Ask before driving it again.`,
                423,
            );
        }
        let device = this.state.getDeviceOrThrow(udid);
        if (device.lease && device.lease.ownerInstanceId !== AGENT_TOOL_OWNER) {
            throw new AppError("device_busy", "Another agent control lease is active on this simulator.", 409);
        }
        if (!device.lease) {
            await this.acquireLease({ udid, ownerInstanceId: AGENT_TOOL_OWNER, reason: "Copilot agent", ttlSeconds: AGENT_LEASE_TTL_SECONDS });
            device = this.state.getDeviceOrThrow(udid);
        } else {
            this.state.renewLease({ udid, leaseId: device.lease.leaseId, ttlSeconds: AGENT_LEASE_TTL_SECONDS });
        }
        const leaseId = device.lease.leaseId;
        clearTimeout(this.agentLeaseTimers.get(udid));
        try {
            return await this.withLeaseOperation({ udid, leaseId, operation }, fn);
        } finally {
            const timer = setTimeout(() => {
                this.agentLeaseTimers.delete(udid);
                const current = this.state.devices.get(udid)?.lease;
                if (current?.leaseId === leaseId) {
                    void this.releaseLease({ udid, leaseId }).catch(() => {});
                }
            }, AGENT_LEASE_IDLE_RELEASE_MS);
            timer.unref?.();
            this.agentLeaseTimers.set(udid, timer);
        }
    }

    async assertDeviceAvailable(udid) {
        await this.refreshDevices();
        const device = this.state.getDeviceOrThrow(udid);
        if (device.isAvailable === false) {
            throw new AppError("device_unavailable", `Simulator device is unavailable: ${device.name}`, 409);
        }
        return device;
    }

    async diagnoseNativeBackend() {
        if (!this.nativeBridge) {
            throw new AppError("native_bridge_unconfigured", "Native bridge path is not configured.", 500);
        }
        return await this.nativeBridge.send("diagnose");
    }

    async dispose() {
        for (const timer of this.agentLeaseTimers.values()) {
            clearTimeout(timer);
        }
        await this.video.stopAll();
        await this.nativeBridge?.stop();
    }

    async refreshDevices() {
        const listed = await this.simctl.listDevices();
        this.state.updateFromList(listed);
        for (const device of listed) {
            if (device.state !== "Booted") {
                this.keyboardSynchronized.delete(device.udid);
            }
        }
        return listed;
    }

    describeOwnership(udid) {
        return this.lifecycle?.describeDevice(udid) ?? { bootedByExtension: false, otherSessions: 0 };
    }

    async listDevices() {
        const devices = await this.refreshDevices();
        return devices.map((device) => ({
            udid: device.udid,
            name: device.name,
            runtime: device.runtime,
            runtimeLabel: normalizeRuntime(device.runtime),
            state: device.state,
            isAvailable: device.isAvailable,
            deviceTypeIdentifier: device.deviceTypeIdentifier,
            deviceFamily: deviceFamily(device),
            lastUsedAt: device.lastUsedAt,
            ...this.describeOwnership(device.udid),
        }));
    }

    async listDevicePicker(currentUdid) {
        await this.refreshDevices();
        return this.state.listDevicePicker(currentUdid);
    }

    async resolveDeviceUdid(preferredUdid) {
        const devices = await this.refreshDevices();
        if (devices.length === 0) {
            throw new AppError("no_simulators", "No iOS simulator devices are available.", 404);
        }

        if (preferredUdid) {
            const found = devices.find((device) => device.udid === preferredUdid);
            if (!found) {
                throw new AppError("unknown_device", `Simulator device not found: ${preferredUdid}`, 404);
            }
            if (found.isAvailable === false) {
                throw new AppError("device_unavailable", `Simulator device is unavailable: ${found.name}`, 409);
            }
            return found.udid;
        }

        const booted = devices.find((device) => device.state === "Booted" && device.isAvailable);
        if (booted) {
            return booted.udid;
        }

        const available = devices.find((device) => device.isAvailable);
        if (available) {
            return available.udid;
        }

        throw new AppError("no_available_device", "No available simulator device could be selected.", 404);
    }

    async getDeviceState(udid) {
        await this.refreshDevices();
        const device = this.state.getDeviceOrThrow(udid);
        if (device.state === "Booted") {
            await this.applyKeyboardMode(udid).catch(() => {});
            await this.refreshScreenMetrics(udid).catch(() => {});
        }
        return this.state.snapshot(udid);
    }

    async ensureBooted(udid) {
        await this.refreshDevices();
        const device = this.state.getDeviceOrThrow(udid);
        if (device.state !== "Booted") {
            return await this.bootDevice(udid);
        }
        await this.applyKeyboardMode(udid);
        if (!device.screen?.source || device.screen.source === "device-type") {
            await this.refreshScreenMetrics(udid);
        }
        return this.state.snapshot(udid);
    }

    async bootDevice(udid, { recordOwnership = true } = {}) {
        return await this.withDeviceLock(udid, async () => {
            await this.refreshDevices();
            let device = this.state.getDeviceOrThrow(udid);
            for (let attempt = 0; device.state === "Shutting Down" && attempt < 60; attempt += 1) {
                await new Promise((resolve) => setTimeout(resolve, 500));
                await this.refreshDevices();
                device = this.state.getDeviceOrThrow(udid);
            }
            if (device.state === "Booted") {
                return await this.afterBoot(udid);
            }
            // Only a Shutdown -> Booted transition we perform makes the device ours. A device
            // someone else is already booting stays theirs.
            const ours = recordOwnership && device.state === "Shutdown";
            this.state.setDeviceState(udid, "Booting");
            if (ours) {
                await this.lifecycle?.recordBootIntent(udid);
            }
            let booted;
            try {
                booted = await this.simctl.bootDevice(udid);
            } catch (error) {
                if (ours) {
                    await this.simctl.forceShutdownDevice(udid).catch(() => {});
                    await this.lifecycle?.forgetBoot(udid);
                }
                await this.refreshDevices().catch(() => {});
                this.state.notify(udid);
                throw error;
            }
            if (ours && booted?.alreadyRunning) {
                // Someone else booted it between our state check and our boot: it is theirs.
                await this.lifecycle?.forgetBoot(udid);
            } else if (ours) {
                await this.lifecycle?.confirmBoot(udid);
            }
            return await this.afterBoot(udid);
        });
    }

    async afterBoot(udid) {
        await this.refreshDevices();
        await this.applyKeyboardMode(udid).catch(() => {});
        await this.refreshScreenMetrics(udid).catch(() => {});
        this.state.notify(udid);
        return this.state.snapshot(udid);
    }

    prepareBoot(udid) {
        return this.state.setDeviceState(udid, "Booting");
    }

    async completePreparedBoot(udid) {
        return await this.bootDevice(udid);
    }

    async shutdownDevice(udid) {
        return await this.withDeviceLock(udid, async () => {
            await this.video.stopForDevice(udid, "device-shutdown");
            await this.simctl.forceShutdownDevice(udid);
            await this.lifecycle?.forgetBoot(udid);
            this.keyboardSynchronized.delete(udid);
            await this.refreshDevices();
            this.state.notify(udid);
            return this.state.snapshot(udid);
        });
    }

    async restartDevice(udid) {
        const ours = this.lifecycle?.isBootedByExtension(udid) ?? false;
        await this.shutdownDevice(udid);
        return await this.bootDevice(udid, { recordOwnership: ours });
    }

    captureScreen(udid) {
        return this.screen.captureScreen(udid);
    }

    startVideoRecording(input) {
        this.activity(input.udid);
        return this.video.start(input);
    }

    stopVideoRecording(input) {
        return this.video.stop(input);
    }

    getFramePng(udid) {
        return this.screen.getFramePng(udid);
    }

    refreshScreenMetrics(udid) {
        return this.screen.refreshScreenMetrics(udid);
    }

    /**
     * Screen size in points (pixels / device scale) for the current orientation, the coordinate
     * space agent tools use. Measured from a fresh screenshot so rotation is always reflected.
     */
    async pointGeometry(udid, { image = null } = {}) {
        const device = this.state.getDeviceOrThrow(udid);
        const png = image ?? (await this.simctl.screenshotPngBuffer(udid));
        const pixels = this.simctl.parsePngDimensions(png);
        this.state.updateScreenMetrics(udid, pixels, "screenshot");
        const profile = await this.simctl.deviceScreenProfile(device.deviceTypeIdentifier);
        const scale = profile?.scale ?? 1;
        return {
            scale,
            pixelWidth: pixels.width,
            pixelHeight: pixels.height,
            width: Math.round(pixels.width / scale),
            height: Math.round(pixels.height / scale),
        };
    }

    setStreamPreferences(udid, preferences) {
        return this.state.setStreamPreferences(udid, preferences);
    }

    async setKeyboardMode(udid, mode) {
        if (!KEYBOARD_MODES.has(mode)) {
            throw new AppError("unsupported_keyboard_mode", `Unsupported keyboard mode: ${mode}`, 400);
        }
        await this.assertDeviceAvailable(udid);
        if (!this.nativeBridge) {
            throw new AppError("native_bridge_unconfigured", "Native bridge path is not configured.", 500);
        }
        await this.applyKeyboardMode(udid, mode, true);
        return this.state.setKeyboardMode(udid, mode);
    }

    async applyKeyboardMode(udid, mode = null, force = false) {
        if (!force && this.keyboardSynchronized.has(udid)) {
            return;
        }
        if (!this.nativeBridge) {
            throw new AppError("native_bridge_unconfigured", "Native bridge path is not configured.", 500);
        }
        const device = this.state.getDeviceOrThrow(udid);
        if (device.state !== "Booted") {
            return;
        }
        const nextMode = mode ?? device.keyboard?.mode ?? "hardware";
        await this.nativeBridge.send("setHardwareKeyboard", {
            udid,
            connected: nextMode !== "software",
        });
        this.keyboardSynchronized.add(udid);
    }

    /**
     * Types text HID cannot (non-ASCII) by pasting it, then puts the previous clipboard back.
     */
    async pasteText(udid, text) {
        const previous = await this.simctl.getPasteboard(udid).catch(() => null);
        await this.simctl.setPasteboard(udid, text);
        const result = await this.nativeBridge.send("sendKey", { udid, code: "KeyV", modifiers: ["command"], phase: "press" });
        if (previous !== null) {
            // The app reads the pasteboard asynchronously after Cmd-V.
            await new Promise((resolve) => setTimeout(resolve, 500));
            await this.simctl.setPasteboard(udid, previous).catch(() => {});
        }
        return result;
    }

    createMjpegStream(input) {
        return this.screen.createMjpegStream(input);
    }

    createH264Stream(input) {
        return this.screen.createH264Stream(input);
    }

    rotateDevice(...args) {
        this.activity(typeof args[0] === "string" ? args[0] : args[0]?.udid);
        return this.input.rotateDevice(...args);
    }

    goHome(input) {
        this.activity(input?.udid);
        return this.input.goHome(input);
    }

    pressButton(input, maybeButton) {
        this.activity(typeof input === "string" ? input : input?.udid);
        return this.input.pressButton(input, maybeButton);
    }

    tap(input) {
        this.activity(input.udid);
        return this.input.tap(input);
    }

    swipe(input) {
        this.activity(input.udid);
        return this.input.swipe(input);
    }

    touch(input) {
        this.activity(input.udid);
        return this.input.touch(input);
    }

    prepareTouchStream(udid) {
        return this.input.prepareTouchStream(udid);
    }

    notifyTouch(input) {
        this.activity(input.udid);
        return this.input.notifyTouch(input);
    }

    sendKey(input) {
        this.activity(input.udid);
        return this.input.sendKey(input);
    }

    sendText(input) {
        this.activity(input.udid);
        return this.input.sendText(input);
    }

    performInputs(input) {
        this.activity(input.udid);
        return this.input.performInputs(input);
    }
}
