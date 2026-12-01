import { open, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_REPORT_BYTES = 2 * 1024 * 1024;

export function defaultReportsDir() {
    return path.join(os.homedir(), "Library", "Logs", "DiagnosticReports");
}

async function readHead(file, bytes) {
    const handle = await open(file, "r");
    try {
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
        return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
        await handle.close();
    }
}

/**
 * Summarizes an `.ips` crash report (a JSON header line followed by a JSON body).
 */
export function summarizeIps(text, { maxFrames = 15 } = {}) {
    const newline = text.indexOf("\n");
    const header = JSON.parse(newline === -1 ? text : text.slice(0, newline));
    let body = {};
    try {
        body = newline === -1 ? {} : JSON.parse(text.slice(newline + 1));
    } catch {
        body = {};
    }
    const images = body.usedImages ?? [];
    const thread = body.threads?.[body.faultingThread ?? 0];
    const frames = (thread?.frames ?? []).slice(0, maxFrames).map((frame) => {
        const image = images[frame.imageIndex]?.name ?? "?";
        const symbol = frame.symbol ? `${frame.symbol} + ${frame.symbolLocation ?? 0}` : `0x${Number(frame.imageOffset ?? 0).toString(16)}`;
        return `${image} ${symbol}`;
    });
    const exception = body.exception ? [body.exception.type, body.exception.signal, body.exception.codes].filter(Boolean).join(" ") : null;
    const asi = body.asi ? Object.values(body.asi).flat().join(" ") : null;
    return {
        process: body.procName ?? header.app_name ?? header.name ?? null,
        bundleId: body.bundleInfo?.CFBundleIdentifier ?? header.bundleID ?? null,
        timestamp: header.timestamp ?? body.captureTime ?? null,
        exception,
        termination: body.termination?.indicator ?? body.termination?.reasons?.join("; ") ?? null,
        applicationSpecificInfo: asi,
        frames,
    };
}

/**
 * Recent crash reports for apps running in one simulator. Simulator crashes are written on the
 * host; the device UDID appears in the crashed binary's path.
 */
export async function recentCrashReports(udid, { process: processName = null, sinceMs = 24 * 60 * 60_000, limit = 3, dir = defaultReportsDir() } = {}) {
    let names;
    try {
        names = (await readdir(dir)).filter((name) => name.endsWith(".ips"));
    } catch {
        return [];
    }
    const cutoff = Date.now() - sinceMs;
    const candidates = [];
    for (const name of names) {
        const file = path.join(dir, name);
        const info = await stat(file).catch(() => null);
        if (info && info.mtimeMs >= cutoff) {
            candidates.push({ file, mtimeMs: info.mtimeMs, size: info.size });
        }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const needle = `/DEVICES/${udid.toUpperCase()}/`;
    const reports = [];
    for (const candidate of candidates) {
        if (reports.length >= limit) {
            break;
        }
        const text = await readHead(candidate.file, Math.min(candidate.size, MAX_REPORT_BYTES)).catch(() => "");
        if (!text.toUpperCase().includes(needle)) {
            continue;
        }
        try {
            const summary = summarizeIps(text);
            if (processName && summary.process !== processName && summary.bundleId !== processName) {
                continue;
            }
            reports.push({ path: candidate.file, ...summary });
        } catch {
            // Not a JSON .ips report.
        }
    }
    return reports;
}
