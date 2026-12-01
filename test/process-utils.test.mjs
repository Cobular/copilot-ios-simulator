import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
    findLaunchdSim,
    isPidAlive,
    parsePsOutput,
    processStartTime,
    runCommand,
    sleep,
    terminateProcess,
} from "../.github/extensions/ios-simulator/lib/process-utils.mjs";

const PS_SAMPLE = [
    "  501     1 Thu Nov 19 22:28:44 2026     /Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/XPCServices/SimLaunchHost.arm64.xpc/Contents/MacOS/SimLaunchHost.arm64",
    "27035     1 Mon Nov 30 20:06:13 2026     launchd_sim /Users/me/Library/Developer/CoreSimulator/Devices/585941F1-DA9C-4F61-9D6B-E8AD187B7EE8/data/var/run/launchd_bootstrap.plist",
    "63800     1 Tue Dec  1 12:57:02 2026     launchd_sim /Users/me/Library/Developer/CoreSimulator/Devices/76EB758B-2DF6-43F2-95FF-CF1A3395BCE7/data/var/run/launchd_bootstrap.plist",
    "63833 63800 Tue Dec  1 12:57:03 2026     /usr/libexec/CoreSimulatorBridge",
].join("\n");

test("parses ps rows including the five-field start time", () => {
    const rows = parsePsOutput(PS_SAMPLE);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[2], {
        pid: 63800,
        ppid: 1,
        startTime: "Tue Dec 1 12:57:02 2026",
        command:
            "launchd_sim /Users/me/Library/Developer/CoreSimulator/Devices/76EB758B-2DF6-43F2-95FF-CF1A3395BCE7/data/var/run/launchd_bootstrap.plist",
    });
});

test("finds the launchd_sim of exactly one simulator, whatever the UDID's case", () => {
    const rows = parsePsOutput(PS_SAMPLE);
    assert.equal(findLaunchdSim(rows, "76eb758b-2df6-43f2-95ff-cf1a3395bce7")?.pid, 63800);
    assert.equal(findLaunchdSim(rows, "585941F1-DA9C-4F61-9D6B-E8AD187B7EE8")?.pid, 27035);
    assert.equal(findLaunchdSim(rows, "00000000-0000-0000-0000-000000000000"), null);
});

test("runCommand stops the whole process group on timeout", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "proc-test-"));
    const pidFile = path.join(dir, "grandchild.pid");
    const script = path.join(dir, "hang.sh");
    await writeFile(script, `#!/bin/sh\nsleep 300 &\necho $! > "${pidFile}"\nwait\n`);
    await chmod(script, 0o755);
    try {
        const started = Date.now();
        await assert.rejects(runCommand(script, [], { timeoutMs: 500, killGraceMs: 500 }), (error) => error.code === "command_timeout");
        assert.ok(Date.now() - started < 5_000);
        const grandchild = Number(readFileSync(pidFile, "utf8"));
        await sleep(200);
        assert.equal(isPidAlive(grandchild), false, "the backgrounded grandchild must not survive");
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("runCommand escalates to SIGKILL when SIGTERM is ignored", async () => {
    const started = Date.now();
    await assert.rejects(
        runCommand("/bin/sh", ["-c", "trap '' TERM; sleep 300"], { timeoutMs: 300, killGraceMs: 300 }),
        (error) => error.code === "command_timeout",
    );
    assert.ok(Date.now() - started < 5_000);
});

test("runCommand reports failures with stderr and drains large output", async () => {
    await assert.rejects(runCommand("/bin/sh", ["-c", "echo boom >&2; exit 3"]), (error) => error.message === "boom");
    const { stdout } = await runCommand("/bin/sh", ["-c", "head -c 3000000 /dev/zero | tr '\\0' a"]);
    assert.equal(stdout.length, 3_000_000);
});

test("terminateProcess will not signal a recycled pid", async () => {
    const child = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
    try {
        await sleep(100);
        const result = await terminateProcess(child.pid, { startTime: "Thu Jan 1 00:00:00 1970", graceMs: 200 });
        assert.equal(result.alreadyGone, true);
        assert.equal(isPidAlive(child.pid), true);
        const real = await terminateProcess(child.pid, { startTime: processStartTime(child.pid), graceMs: 2_000 });
        assert.equal(real.stopped, true);
    } finally {
        child.kill("SIGKILL");
    }
});
