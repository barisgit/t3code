import { mkdirSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

interface Installation {
	readonly directory: string;
	/** Names every snapshot of this installation; the pid keeps processes sharing a directory apart. */
	readonly stem: string;
	snapshots: number;
}
let installation: Installation | undefined;

/** Heap snapshots contain Session content and secrets, so the file is private and never replaced. */
function captureHeapSnapshot(): void {
	if (installation === undefined) return;
	const { directory, stem } = installation;
	const path = join(directory, `${stem}.${++installation.snapshots}.heapsnapshot`);
	try {
		mkdirSync(directory, { recursive: true });
		writeFileSync(path, Bun.generateHeapSnapshot("v8"), { flag: "wx", mode: 0o600 });
	} catch {
		reportFailure();
	}
}

/**
 * A synchronous fd-2 write reports without an asynchronous stream error: a closed or broken
 * stderr pipe would otherwise raise an unhandled `error` event and end the process. The report
 * itself must not throw either, so a failed write is dropped.
 */
function reportFailure(): void {
	try {
		writeSync(2, "Heap snapshot capture failed.\n");
	} catch {
		// Diagnostics must not end the process they describe, even with unavailable stderr.
	}
}

/**
 * Write one `<timestamp>_<pid>.<n>.heapsnapshot` file into `directory` for each `SIGUSR2` the
 * process receives, independent of tracing; nothing runs until the signal arrives. The process
 * has one handler: installing again retargets it, and only the latest disposer removes it.
 * Windows and runtimes without `Bun.generateHeapSnapshot` skip installation. A failed capture
 * writes one stderr line and never throws, so the signal cannot take the process down.
 */
export function installHeapSnapshotSignal(directory: string): () => void {
	if (process.platform === "win32" || typeof Bun === "undefined") return () => {};
	if (typeof Bun.generateHeapSnapshot !== "function") return () => {};
	const stem = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}_${process.pid}`;
	const current: Installation = { directory, stem, snapshots: 0 };
	const first = installation === undefined;
	installation = current;
	if (first) {
		try {
			process.on("SIGUSR2", captureHeapSnapshot);
		} catch {
			installation = undefined;
			return () => {};
		}
	}
	return () => {
		if (installation !== current) return;
		installation = undefined;
		process.off("SIGUSR2", captureHeapSnapshot);
	};
}
