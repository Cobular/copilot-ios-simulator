import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { timestampName, normalizeRuntime } from "./device-model.mjs";
import { AppError } from "./errors.mjs";
import { recentCrashReports } from "./crash-reports.mjs";
import { runCommand, sleep } from "./process-utils.mjs";

const SETTLE_QUIET_MS = 600;
const SLOW_SETTLE_QUIET_MS = 1_200;
const SETTLE_WINDOW_MS = 2_000;
const SLOW_SETTLE_WINDOW_MS = 5_000;
const SETTLE_RELEVANT_MS = 30_000;
const SLOW_SETTLE_ACTIONS = new Set(["launch", "open_url", "attach", "boot", "terminate"]);
const MAX_TOUCH_PATH_MS = 30_000;

const KEYS = {
    return: ["Enter"],
    enter: ["Enter"],
    tab: ["Tab"],
    escape: ["Escape"],
    space: ["Space"],
    delete: ["Backspace"],
    backspace: ["Backspace"],
    forward_delete: ["Delete"],
    up: ["ArrowUp"],
    down: ["ArrowDown"],
    left: ["ArrowLeft"],
    right: ["ArrowRight"],
    home: ["Home"],
    end: ["End"],
    page_up: ["PageUp"],
    page_down: ["PageDown"],
    select_all: ["KeyA", ["command"]],
    copy: ["KeyC", ["command"]],
    cut: ["KeyX", ["command"]],
    paste: ["KeyV", ["command"]],
    undo: ["KeyZ", ["command"]],
    redo: ["KeyZ", ["command", "shift"]],
};

const BUTTONS = ["home", "lock", "side", "siri", "apple_pay", "volume_up", "volume_down"];

const INTERACT_ACTIONS = [
    "attach",
    "detach",
    "list_devices",
    "screenshot",
    "tap",
    "swipe",
    "touch_path",
    "text",
    "press_key",
    "button",
    "rotate",
    "set_appearance",
    "set_keyboard",
    "get_clipboard",
    "list_apps",
    "logs",
    "crash_report",
    "record_start",
    "record_stop",
];

const MANAGE_ACTIONS = [
    "boot",
    "shutdown",
    "launch",
    "install",
    "terminate",
    "uninstall",
    "open_url",
    "set_clipboard",
    "set_location",
    "clear_location",
    "privacy",
    "push",
    "status_bar",
    "add_media",
];

const point = { type: "number", description: "Device points from the top-left corner." };

export const interactToolSchema = {
    type: "object",
    properties: {
        action: { type: "string", enum: INTERACT_ACTIONS },
        device: { type: "string", description: "Simulator name or UDID. Defaults to the attached simulator, else a running one." },
        open_pane: { type: "boolean", description: "attach: open the live iOS Simulator pane (default true)." },
        x: point,
        y: point,
        x2: { ...point, description: "swipe: end x in points." },
        y2: { ...point, description: "swipe: end y in points." },
        duration_ms: { type: "number", description: "tap: hold time (over 500 is a long press); swipe: gesture duration." },
        points: {
            type: "array",
            description: "touch_path: finger path; dt_ms is the delay before moving to that point.",
            items: {
                type: "object",
                properties: { x: { type: "number" }, y: { type: "number" }, dt_ms: { type: "number" } },
                required: ["x", "y"],
            },
        },
        text: { type: "string", description: "text: characters to type into the focused field." },
        key: { type: "string", enum: Object.keys(KEYS), description: "press_key: key or edit command." },
        count: { type: "integer", minimum: 1, maximum: 20, description: "press_key: repeat count." },
        button: { type: "string", enum: BUTTONS },
        direction: { type: "string", enum: ["left", "right"], description: "rotate: quarter turn direction." },
        appearance: { type: "string", enum: ["light", "dark"] },
        keyboard: { type: "string", enum: ["show", "hide"], description: "set_keyboard: show or hide the software keyboard." },
        settle: { type: "boolean", description: "screenshot: wait for the screen to stop changing after the last action (default true)." },
        save: { type: "boolean", description: "screenshot: also save the full-resolution PNG to the session files." },
        all: { type: "boolean", description: "list_apps: include system apps." },
        process: { type: "string", description: "logs/crash_report: process name or bundle id to filter by." },
        predicate: { type: "string", description: "logs: NSPredicate for `log show`." },
        last: { type: "string", description: "logs: time window such as 30s, 2m, 1h (default 2m)." },
        max_lines: { type: "integer", minimum: 1, maximum: 2000 },
        max_duration_s: { type: "integer", minimum: 1, maximum: 600, description: "record_start: auto-stop after this many seconds (default 120)." },
    },
    required: ["action"],
};

export const manageToolSchema = {
    type: "object",
    properties: {
        action: { type: "string", enum: MANAGE_ACTIONS },
        device: { type: "string", description: "Simulator name or UDID. Defaults to the attached simulator, else a running one." },
        force: { type: "boolean", description: "shutdown: allow shutting down a simulator the extension did not boot. Only when the user asked." },
        app_path: { type: "string", description: "Absolute path to a built .app (install, or launch to install first)." },
        bundle_id: { type: "string" },
        args: { type: "array", items: { type: "string" }, description: "launch: process arguments." },
        env: { type: "object", additionalProperties: { type: "string" }, description: "launch: environment variables." },
        url: { type: "string" },
        text: { type: "string", description: "set_clipboard: text." },
        latitude: { type: "number" },
        longitude: { type: "number" },
        privacy_action: { type: "string", enum: ["grant", "revoke", "reset"] },
        service: { type: "string", description: "privacy: e.g. all, calendar, contacts, location, location-always, photos, photos-add, media-library, microphone, motion, reminders, siri, camera." },
        payload: { type: "object", description: "push: APNs payload with an `aps` key." },
        overrides: {
            type: "object",
            description: "status_bar: any of time, dataNetwork, wifiMode, wifiBars, cellularMode, cellularBars, operatorName, batteryState, batteryLevel.",
        },
        clear: { type: "boolean", description: "status_bar: clear overrides instead." },
        paths: { type: "array", items: { type: "string" }, description: "add_media: photo or video files." },
    },
    required: ["action"],
};

function ok(text, images = []) {
    const result = { textResultForLlm: text, resultType: "success" };
    if (images.length > 0) {
        result.binaryResultsForLlm = images;
    }
    return result;
}

function failure(error) {
    const code = error instanceof AppError ? error.code : "internal_error";
    const message = error?.message ?? String(error);
    return { textResultForLlm: `Error (${code}): ${message}`, resultType: "failure", error: message };
}

function seconds(ms) {
    return (ms / 1000).toFixed(1);
}

function requireNumber(args, name) {
    const value = args[name];
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new AppError("invalid_input", `${name} is required.`, 400);
    }
    return value;
}

function requireString(args, name) {
    const value = args[name];
    if (typeof value !== "string" || value.length === 0) {
        throw new AppError("invalid_input", `${name} is required.`, 400);
    }
    return value;
}

function runtimeVersion(runtime) {
    const match = String(runtime ?? "").match(/(\d+)(?:-(\d+))?(?:-(\d+))?$/);
    return match ? match.slice(1).map((part) => Number(part ?? 0)) : [0, 0, 0];
}

function compareVersions(a, b) {
    for (let index = 0; index < 3; index += 1) {
        if (a[index] !== b[index]) {
            return a[index] - b[index];
        }
    }
    return 0;
}

/**
 * Agent-facing simulator tools, modelled on Claude Code Desktop's simulator tool: attach first,
 * coordinates in device points, screenshots that wait for the screen to settle after an action.
 */
export class AgentTools {
    constructor({ manager, lifecycle, openPane, artifactsRoot, log = () => {} }) {
        this.manager = manager;
        this.lifecycle = lifecycle;
        this.openPane = openPane;
        this.artifactsRoot = artifactsRoot;
        this.log = log;
        this.attached = null;
        this.geometry = new Map();
        this.lastAction = null;
        this.recordings = new Map();
    }

    definitions() {
        return [
            {
                name: "ios_simulator",
                description:
                    "See and drive an iOS Simulator like a user. Call `attach` first, before building: it selects a simulator (the named one, the attached one, or one already running, booting one only if none is), opens the live iOS Simulator pane, and reports the coordinate space. Coordinates are device points with the origin at the top left, matching screenshot pixels. Screenshots and input work without the pane. After launch, open_url or an input action, `screenshot` waits for the screen to stop changing and says how long it waited. Swipes starting within 4 points of an edge trigger system edge gestures. Simulators this extension boots shut down after 10 minutes without use or when the session ends; simulators the user started are never shut down. Use ios_simulator_manage to install or launch apps, open URLs, or change device settings.",
                parameters: interactToolSchema,
                skipPermission: true,
                handler: (args) => this.run(args, "interact"),
            },
            {
                name: "ios_simulator_manage",
                description:
                    "Manage iOS Simulator devices and apps: boot or shut down a simulator, install, launch (installs app_path first when given; optional args and env), terminate or uninstall apps, open URLs and deep links, set the clipboard or location, grant or revoke privacy permissions, send push notifications, override the status bar, add photos or videos. Acts on the attached simulator unless `device` is given.",
                parameters: manageToolSchema,
                handler: (args) => this.run(args, "manage"),
            },
        ];
    }

    async run(args, surface) {
        const allowed = surface === "interact" ? INTERACT_ACTIONS : MANAGE_ACTIONS;
        if (!allowed.includes(args?.action)) {
            return failure(new AppError("invalid_action", `Unknown action: ${args?.action}. Expected one of ${allowed.join(", ")}.`, 400));
        }
        try {
            return await this[`action_${args.action}`](args);
        } catch (error) {
            return failure(error);
        }
    }

    async findDevice(selector) {
        const devices = await this.manager.listDevices();
        const wanted = selector.toLowerCase();
        const matches = devices.filter((device) => device.udid.toLowerCase() === wanted || device.name.toLowerCase() === wanted);
        if (matches.length === 0) {
            const names = [...new Set(devices.filter((device) => device.isAvailable).map((device) => device.name))].join(", ");
            throw new AppError("unknown_device", `No simulator named or with UDID "${selector}". Available: ${names}.`, 404);
        }
        matches.sort(
            (a, b) =>
                Number(b.state === "Booted") - Number(a.state === "Booted") ||
                compareVersions(runtimeVersion(b.runtime), runtimeVersion(a.runtime)),
        );
        return matches[0];
    }

    /**
     * The device an action applies to: the named one, else the attached one, else one already
     * running. Returns null when nothing qualifies.
     */
    async resolveDevice(selector) {
        if (selector) {
            return await this.findDevice(selector);
        }
        const devices = await this.manager.listDevices();
        if (this.attached) {
            const attached = devices.find((device) => device.udid === this.attached);
            if (attached) {
                return attached;
            }
            this.attached = null;
        }
        return devices.find((device) => device.state === "Booted" && device.isAvailable) ?? null;
    }

    async deviceToBoot() {
        const devices = (await this.manager.listDevices()).filter(
            (device) => device.isAvailable && device.runtime.includes("iOS") && device.deviceFamily === "phone",
        );
        if (devices.length === 0) {
            throw new AppError("no_simulators", "No available iPhone simulators. Create one in Xcode or with `xcrun simctl create`.", 404);
        }
        devices.sort(
            (a, b) =>
                String(b.lastUsedAt ?? "").localeCompare(String(a.lastUsedAt ?? "")) ||
                compareVersions(runtimeVersion(b.runtime), runtimeVersion(a.runtime)) ||
                a.name.localeCompare(b.name),
        );
        return devices[0];
    }

    async bootedDevice(selector, { boot = false } = {}) {
        let device = await this.resolveDevice(selector);
        if (!device) {
            if (!boot) {
                throw new AppError("no_booted_simulator", "No simulator is attached or running. Call ios_simulator with action `attach` first.", 409);
            }
            device = await this.deviceToBoot();
        }
        if (device.state !== "Booted" && !boot) {
            throw new AppError("device_not_booted", `${device.name} is ${device.state}. Call ios_simulator with action \`attach\` to boot it.`, 409);
        }
        // Claim before booting so a slow boot can never look like an idle simulator.
        await this.lifecycle?.claimAgent(device.udid);
        if (device.state !== "Booted") {
            await this.manager.ensureBooted(device.udid);
            device = (await this.manager.listDevices()).find((candidate) => candidate.udid === device.udid) ?? device;
            this.manager.activity(device.udid);
        }
        return device;
    }

    label(device) {
        return `${device.name} (${normalizeRuntime(device.runtime)}, ${device.udid})`;
    }

    async geometryFor(udid, image = null) {
        if (image || !this.geometry.has(udid)) {
            this.geometry.set(udid, await this.manager.pointGeometry(udid, { image }));
        }
        return this.geometry.get(udid);
    }

    async normalized(udid, x, y) {
        const geometry = await this.geometryFor(udid);
        const slack = 1;
        if (x < -slack || y < -slack || x > geometry.width + slack || y > geometry.height + slack) {
            throw new AppError(
                "out_of_bounds",
                `(${x}, ${y}) is outside the ${geometry.width}x${geometry.height} point screen. Take a screenshot to check the coordinate space.`,
                400,
            );
        }
        return { x: Math.min(1, Math.max(0, x / geometry.width)), y: Math.min(1, Math.max(0, y / geometry.height)) };
    }

    markAction(udid, kind) {
        this.lastAction = { udid, kind, at: Date.now() };
        this.manager.activity(udid);
    }

    async input(udid, operation, kind, fn) {
        const result = await this.manager.withAgentControl(udid, operation, fn);
        this.markAction(udid, kind);
        return result;
    }

    async action_list_devices() {
        const devices = await this.manager.listDevices();
        const lines = devices
            .filter((device) => device.isAvailable)
            .map((device) => {
                const notes = [];
                if (device.udid === this.attached) notes.push("attached");
                if (device.bootedByExtension) notes.push("booted by this extension");
                if (device.otherSessions > 0) notes.push(`in use by ${device.otherSessions} other session(s)`);
                return `- ${device.name} | ${normalizeRuntime(device.runtime)} | ${device.state} | ${device.udid}${notes.length ? ` | ${notes.join(", ")}` : ""}`;
            });
        return ok(lines.length > 0 ? lines.join("\n") : "No available simulators.");
    }

    async action_attach(args) {
        const before = await this.resolveDevice(args.device);
        const wasRunning = before?.state === "Booted";
        const device = await this.bootedDevice(args.device, { boot: true });
        this.attached = device.udid;
        this.markAction(device.udid, "attach");
        if (args.open_pane !== false) {
            this.openPane?.(device.udid);
        }
        const geometry = await this.geometryFor(device.udid, await this.manager.simctl.screenshotPngBuffer(device.udid));
        const ownership = this.manager.describeOwnership(device.udid);
        const lines = [
            `Attached to ${this.label(device)}.`,
            wasRunning
                ? ownership.bootedByExtension
                    ? "It was already running (booted by this extension)."
                    : "It was already running; it will not be shut down automatically."
                : "Booted it; it shuts down automatically after 10 minutes without use or when this session ends.",
            `Coordinate space for tap/swipe: ${geometry.width}x${geometry.height} points (scale ${geometry.scale}x).`,
        ];
        if (ownership.otherSessions > 0) {
            lines.push(`Another Copilot session is also using this simulator (${ownership.otherSessions}).`);
        }
        return ok(lines.join("\n"));
    }

    async action_detach() {
        if (!this.attached) {
            return ok("No simulator is attached.");
        }
        const udid = this.attached;
        this.attached = null;
        await this.lifecycle?.releaseAgent(udid);
        const ours = this.manager.describeOwnership(udid).bootedByExtension;
        return ok(ours ? "Detached. The simulator shuts down after 10 minutes unless it is used again." : "Detached.");
    }

    async capture(udid) {
        return await this.manager.simctl.screenshotPngBuffer(udid);
    }

    async captureSettled(udid, settle) {
        const last = this.lastAction?.udid === udid ? this.lastAction : null;
        let image = await this.capture(udid);
        if (!settle || !last) {
            return { image, note: null };
        }
        if (Date.now() - last.at > SETTLE_RELEVANT_MS) {
            return { image, note: null };
        }
        const slow = SLOW_SETTLE_ACTIONS.has(last.kind);
        const windowMs = slow ? SLOW_SETTLE_WINDOW_MS : SETTLE_WINDOW_MS;
        const quietMs = slow ? SLOW_SETTLE_QUIET_MS : SETTLE_QUIET_MS;
        let hash = createHash("sha1").update(image).digest("hex");
        let changedAt = Date.now();
        // Wait until the screen has been still for quietMs, for at most windowMs.
        const deadline = Date.now() + windowMs;
        while (Date.now() < deadline) {
            await sleep(150);
            const next = await this.capture(udid);
            const nextHash = createHash("sha1").update(next).digest("hex");
            if (nextHash !== hash) {
                hash = nextHash;
                image = next;
                changedAt = Date.now();
            } else if (Date.now() - changedAt >= quietMs) {
                return {
                    image,
                    note: `Captured ${seconds(Date.now() - last.at)}s after '${last.kind}'; the screen had not changed for ${seconds(Date.now() - changedAt)}s.`,
                };
            }
        }
        return {
            image,
            note: `The screen was still changing ${seconds(Date.now() - last.at)}s after '${last.kind}', so this may show a transition. Take another screenshot if it looks mid-animation.`,
        };
    }

    async toPointJpeg(image, geometry) {
        const dir = await mkdtemp(path.join(os.tmpdir(), "ios-sim-shot-"));
        try {
            const input = path.join(dir, "in.png");
            const output = path.join(dir, "out.jpg");
            await writeFile(input, image);
            await runCommand(
                "/usr/bin/sips",
                ["-s", "format", "jpeg", "-s", "formatOptions", "80", "-z", String(geometry.height), String(geometry.width), input, "--out", output],
                { timeoutMs: 20_000 },
            );
            return await readFile(output);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }

    async action_screenshot(args) {
        const device = await this.bootedDevice(args.device);
        const { image, note } = await this.captureSettled(device.udid, args.settle !== false);
        const geometry = await this.geometryFor(device.udid, image);
        const jpeg = await this.toPointJpeg(image, geometry);
        const lines = [`${device.name}: ${geometry.width}x${geometry.height} points.`];
        if (note) {
            lines.push(note);
        }
        if (args.save) {
            const root = this.artifactsRoot();
            if (root) {
                const dir = path.join(root, device.udid);
                await mkdir(dir, { recursive: true });
                const file = path.join(dir, `screenshot-${timestampName()}.png`);
                await writeFile(file, image);
                lines.push(`Saved full resolution PNG to ${file}`);
            }
        }
        this.manager.activity(device.udid);
        return ok(lines.join("\n"), [{ type: "image", mimeType: "image/jpeg", data: jpeg.toString("base64"), description: `${device.name} screen` }]);
    }

    async action_tap(args) {
        const device = await this.bootedDevice(args.device);
        const x = requireNumber(args, "x");
        const y = requireNumber(args, "y");
        const target = await this.normalized(device.udid, x, y);
        const durationMs = Math.max(0, Math.min(10_000, args.duration_ms ?? 80));
        await this.input(device.udid, durationMs > 400 ? "Long press" : "Tap", "tap", async () => {
            if (durationMs <= 400) {
                return await this.manager.input.tap({ udid: device.udid, ...target, coordinateSpace: "normalized", durationMs });
            }
            await this.manager.input.touch({ udid: device.udid, phase: "down", ...target, coordinateSpace: "normalized" });
            await sleep(durationMs);
            return await this.manager.input.touch({ udid: device.udid, phase: "up", ...target, coordinateSpace: "normalized" });
        });
        return ok(`${durationMs > 400 ? "Long-pressed" : "Tapped"} (${x}, ${y}).`);
    }

    async action_swipe(args) {
        const device = await this.bootedDevice(args.device);
        const start = await this.normalized(device.udid, requireNumber(args, "x"), requireNumber(args, "y"));
        const end = await this.normalized(device.udid, requireNumber(args, "x2"), requireNumber(args, "y2"));
        const durationMs = Math.max(50, Math.min(5_000, args.duration_ms ?? 300));
        await this.input(device.udid, "Swipe", "swipe", () =>
            this.manager.input.swipe({
                udid: device.udid,
                startX: start.x,
                startY: start.y,
                endX: end.x,
                endY: end.y,
                coordinateSpace: "normalized",
                durationMs,
            }),
        );
        return ok(`Swiped (${args.x}, ${args.y}) to (${args.x2}, ${args.y2}).`);
    }

    async action_touch_path(args) {
        const device = await this.bootedDevice(args.device);
        const points = Array.isArray(args.points) ? args.points : [];
        if (points.length < 2) {
            throw new AppError("invalid_input", "points needs at least two {x, y} entries.", 400);
        }
        const total = points.reduce((sum, item) => sum + Math.max(0, item.dt_ms ?? 16), 0);
        if (total > MAX_TOUCH_PATH_MS) {
            throw new AppError("invalid_input", "A touch path may last at most 30 seconds.", 400);
        }
        const normalizedPoints = [];
        for (const item of points) {
            normalizedPoints.push({ ...(await this.normalized(device.udid, item.x, item.y)), dt: Math.max(0, item.dt_ms ?? 16) });
        }
        await this.input(device.udid, "Touch path", "touch", async () => {
            const touch = (phase, target) =>
                this.manager.input.touch({ udid: device.udid, phase, x: target.x, y: target.y, coordinateSpace: "normalized" });
            await touch("down", normalizedPoints[0]);
            for (const target of normalizedPoints.slice(1)) {
                await sleep(target.dt);
                await touch("move", target);
            }
            await touch("up", normalizedPoints.at(-1));
        });
        return ok(`Traced a ${points.length}-point touch path over ${seconds(total)}s.`);
    }

    async action_text(args) {
        const device = await this.bootedDevice(args.device);
        const text = requireString(args, "text");
        const result = await this.input(device.udid, "Typing", "text", () => this.manager.input.sendText({ udid: device.udid, text }));
        return ok(`Typed ${[...text].length} character(s)${result?.via === "paste" ? " (pasted, because the text is not plain ASCII)" : ""}.`);
    }

    async action_press_key(args) {
        const device = await this.bootedDevice(args.device);
        const mapping = KEYS[args.key];
        if (!mapping) {
            throw new AppError("invalid_input", `key must be one of ${Object.keys(KEYS).join(", ")}.`, 400);
        }
        const count = Math.max(1, Math.min(20, args.count ?? 1));
        await this.input(device.udid, `Key ${args.key}`, "press_key", async () => {
            for (let index = 0; index < count; index += 1) {
                await this.manager.input.sendKey({ udid: device.udid, code: mapping[0], modifiers: mapping[1] ?? [] });
            }
        });
        return ok(`Pressed ${args.key}${count > 1 ? ` x${count}` : ""}.`);
    }

    async action_button(args) {
        const device = await this.bootedDevice(args.device);
        const button = requireString(args, "button");
        await this.input(device.udid, `Button ${button}`, "button", () => this.manager.input.pressButton({ udid: device.udid, button }));
        return ok(`Pressed the ${button} button.`);
    }

    async action_rotate(args) {
        const device = await this.bootedDevice(args.device);
        const direction = requireString(args, "direction");
        const state = await this.input(device.udid, `Rotate ${direction}`, "rotate", () => this.manager.input.rotateDevice(device.udid, direction));
        this.geometry.delete(device.udid);
        const geometry = await this.geometryFor(device.udid);
        return ok(`Rotated ${direction}; orientation is ${state.orientation}. Coordinate space is now ${geometry.width}x${geometry.height} points.`);
    }

    async action_set_appearance(args) {
        const device = await this.bootedDevice(args.device);
        const appearance = requireString(args, "appearance");
        await this.input(device.udid, `Appearance ${appearance}`, "set_appearance", () => this.manager.simctl.setAppearance(device.udid, appearance));
        return ok(`Set appearance to ${appearance}.`);
    }

    async action_set_keyboard(args) {
        const device = await this.bootedDevice(args.device);
        const mode = requireString(args, "keyboard") === "show" ? "software" : "hardware";
        await this.input(device.udid, "Keyboard", "set_keyboard", () => this.manager.setKeyboardMode(device.udid, mode));
        return ok(mode === "software" ? "The software keyboard will show for text fields." : "The software keyboard is hidden (hardware keyboard connected).");
    }

    async action_get_clipboard(args) {
        const device = await this.bootedDevice(args.device);
        const text = await this.manager.simctl.getPasteboard(device.udid);
        return ok(text.length > 0 ? text : "(clipboard is empty)");
    }

    async action_list_apps(args) {
        const device = await this.bootedDevice(args.device);
        const apps = (await this.manager.simctl.listApps(device.udid)).filter((app) => args.all || app.type === "User");
        if (apps.length === 0) {
            return ok(args.all ? "No apps installed." : "No user apps installed. Pass all: true to include system apps.");
        }
        return ok(apps.map((app) => `- ${app.name} | ${app.bundleId}${app.version ? ` | ${app.version}` : ""}${args.all ? ` | ${app.type}` : ""}`).join("\n"));
    }

    async action_logs(args) {
        const device = await this.bootedDevice(args.device);
        let predicate = args.predicate ?? null;
        if (!predicate && args.process) {
            const name = args.process.replaceAll('"', "");
            predicate = `process == "${name}" OR subsystem == "${name}"`;
        }
        const { lines, totalLines, truncated } = await this.manager.simctl.readLogs(device.udid, {
            last: args.last ?? "2m",
            predicate,
            maxLines: args.max_lines ?? 200,
        });
        const header = truncated ? `Showing the last ${lines.length} of ${totalLines} log lines.` : `${totalLines} log line(s).`;
        return ok([header, ...lines].join("\n"));
    }

    async action_crash_report(args) {
        const device = await this.bootedDevice(args.device);
        const reports = await recentCrashReports(device.udid, { process: args.process ?? null });
        if (reports.length === 0) {
            return ok("No crash reports from this simulator in the last 24 hours.");
        }
        return ok(
            reports
                .map((report) =>
                    [
                        `${report.process ?? "?"} (${report.bundleId ?? "?"}) at ${report.timestamp ?? "?"}`,
                        report.exception ? `Exception: ${report.exception}` : null,
                        report.termination ? `Termination: ${report.termination}` : null,
                        report.applicationSpecificInfo ? `Info: ${report.applicationSpecificInfo}` : null,
                        "Crashed thread:",
                        ...report.frames.map((frame, index) => `  ${index} ${frame}`),
                        `Report: ${report.path}`,
                    ]
                        .filter(Boolean)
                        .join("\n"),
                )
                .join("\n\n"),
        );
    }

    async action_record_start(args) {
        const device = await this.bootedDevice(args.device);
        const metadata = await this.manager.startVideoRecording({
            udid: device.udid,
            leaseId: null,
            maxDurationSeconds: Math.max(1, Math.min(600, args.max_duration_s ?? 120)),
        });
        this.recordings.set(device.udid, metadata.recordingId);
        return ok(`Recording ${device.name} to ${metadata.artifactPath}; it stops after ${metadata.maxDurationSeconds}s or on record_stop.`);
    }

    async action_record_stop(args) {
        const device = await this.bootedDevice(args.device);
        const recordingId = this.recordings.get(device.udid);
        if (!recordingId) {
            throw new AppError("recording_not_found", "No recording was started with record_start on this simulator.", 404);
        }
        this.recordings.delete(device.udid);
        const metadata = await this.manager.stopVideoRecording({ udid: device.udid, leaseId: null, recordingId });
        return ok(`Saved a ${seconds(metadata.durationMs)}s recording (${metadata.byteSize} bytes) to ${metadata.artifactPath}.`);
    }

    async action_boot(args) {
        const device = await this.bootedDevice(args.device, { boot: true });
        return ok(`${this.label(device)} is running.`);
    }

    async action_shutdown(args) {
        const device = await this.resolveDevice(args.device);
        if (!device) {
            throw new AppError("no_booted_simulator", "No simulator is attached or running.", 409);
        }
        if (device.state === "Shutdown") {
            return ok(`${device.name} is already shut down.`);
        }
        const ownership = this.manager.describeOwnership(device.udid);
        if (!ownership.bootedByExtension && !args.force) {
            throw new AppError(
                "not_booted_by_extension",
                `${device.name} was started outside this extension (by the user or another tool). Pass force: true only if the user asked to shut it down.`,
                409,
            );
        }
        await this.lifecycle?.releaseAgent(device.udid);
        await this.manager.shutdownDevice(device.udid);
        if (this.attached === device.udid) {
            this.attached = null;
        }
        return ok(`Shut down ${device.name}.`);
    }

    async action_install(args) {
        const device = await this.bootedDevice(args.device, { boot: true });
        const appPath = requireString(args, "app_path");
        await this.manager.simctl.installApp(device.udid, appPath);
        const bundleId = await this.manager.simctl.bundleIdForApp(appPath);
        this.markAction(device.udid, "install");
        return ok(`Installed ${path.basename(appPath)}${bundleId ? ` (${bundleId})` : ""} on ${device.name}.`);
    }

    async action_launch(args) {
        const device = await this.bootedDevice(args.device, { boot: true });
        let bundleId = args.bundle_id ?? null;
        if (args.app_path) {
            await this.manager.simctl.installApp(device.udid, args.app_path);
            bundleId ??= await this.manager.simctl.bundleIdForApp(args.app_path);
        }
        if (!bundleId) {
            throw new AppError("invalid_input", "bundle_id is required (or an app_path whose Info.plist has CFBundleIdentifier).", 400);
        }
        if (!this.attached) {
            this.attached = device.udid;
            this.openPane?.(device.udid);
        }
        const launched = await this.manager.simctl.launchApp(device.udid, bundleId, { args: args.args ?? [], env: args.env ?? {} });
        this.markAction(device.udid, "launch");
        const geometry = await this.geometryFor(device.udid);
        return ok(
            `Launched ${bundleId}${launched.pid ? ` (pid ${launched.pid})` : ""} on ${device.name}. Coordinate space for tap/swipe: ${geometry.width}x${geometry.height} points.`,
        );
    }

    async action_terminate(args) {
        const device = await this.bootedDevice(args.device);
        const bundleId = requireString(args, "bundle_id");
        const result = await this.manager.simctl.terminateApp(device.udid, bundleId);
        this.markAction(device.udid, "terminate");
        return ok(result.terminated ? `Terminated ${bundleId}.` : `${bundleId} was not running.`);
    }

    async action_uninstall(args) {
        const device = await this.bootedDevice(args.device);
        const bundleId = requireString(args, "bundle_id");
        await this.manager.simctl.uninstallApp(device.udid, bundleId);
        this.markAction(device.udid, "uninstall");
        return ok(`Uninstalled ${bundleId}.`);
    }

    async action_open_url(args) {
        const device = await this.bootedDevice(args.device, { boot: true });
        const url = requireString(args, "url");
        await this.manager.simctl.openUrl(device.udid, url);
        this.markAction(device.udid, "open_url");
        return ok(`Opened ${url}.`);
    }

    async action_set_clipboard(args) {
        const device = await this.bootedDevice(args.device);
        const text = typeof args.text === "string" ? args.text : "";
        if (text.length > 100_000) {
            throw new AppError("invalid_input", "Clipboard text is limited to 100,000 characters.", 400);
        }
        await this.manager.simctl.setPasteboard(device.udid, text);
        this.manager.activity(device.udid);
        return ok(`Set the clipboard (${[...text].length} characters).`);
    }

    async action_set_location(args) {
        const device = await this.bootedDevice(args.device);
        const latitude = requireNumber(args, "latitude");
        const longitude = requireNumber(args, "longitude");
        await this.manager.simctl.setLocation(device.udid, latitude, longitude);
        this.manager.activity(device.udid);
        return ok(`Set the simulated location to ${latitude}, ${longitude}.`);
    }

    async action_clear_location(args) {
        const device = await this.bootedDevice(args.device);
        await this.manager.simctl.clearLocation(device.udid);
        return ok("Cleared the simulated location.");
    }

    async action_privacy(args) {
        const device = await this.bootedDevice(args.device);
        const action = requireString(args, "privacy_action");
        const service = requireString(args, "service");
        if (action !== "reset" && !args.bundle_id) {
            throw new AppError("invalid_input", "bundle_id is required to grant or revoke a permission.", 400);
        }
        await this.manager.simctl.setPrivacy(device.udid, action, service, args.bundle_id ?? null);
        return ok(`${action} ${service}${args.bundle_id ? ` for ${args.bundle_id}` : ""}.`);
    }

    async action_push(args) {
        const device = await this.bootedDevice(args.device);
        const bundleId = requireString(args, "bundle_id");
        if (!args.payload || typeof args.payload !== "object" || !args.payload.aps) {
            throw new AppError("invalid_input", "payload must be an object with an `aps` key.", 400);
        }
        await this.manager.simctl.sendPush(device.udid, bundleId, args.payload);
        this.markAction(device.udid, "push");
        return ok(`Sent a push notification to ${bundleId}.`);
    }

    async action_status_bar(args) {
        const device = await this.bootedDevice(args.device);
        if (args.clear) {
            await this.manager.simctl.clearStatusBar(device.udid);
            return ok("Cleared status bar overrides.");
        }
        await this.manager.simctl.overrideStatusBar(device.udid, args.overrides ?? {});
        return ok("Applied status bar overrides.");
    }

    async action_add_media(args) {
        const device = await this.bootedDevice(args.device);
        const paths = Array.isArray(args.paths) ? args.paths.filter((item) => typeof item === "string") : [];
        if (paths.length === 0) {
            throw new AppError("invalid_input", "paths needs at least one file.", 400);
        }
        await this.manager.simctl.addMedia(device.udid, paths);
        return ok(`Added ${paths.length} file(s) to the photo library.`);
    }
}
