import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { installTracer, type TraceEvent, TraceRecorder, traceNow } from "../index";
import { CpuProfileCapture } from "./cpu-profile";

export { installHeapSnapshotSignal } from "./heap-snapshot";

// String length bounds retained UTF-16 code units, not the encoded file's byte size.
const FLUSH_THRESHOLD_CODE_UNITS = 64 * 1024;
const PROCESS_FLUSH_INTERVAL_MS = 250;
/** Slices below this fold into a per-operation count and total; see `TraceRecorderOptions`. */
const FOLD_BELOW_MICROS = 100;

/** Exclusive mode-0600 trace array; synchronous batches leave no pending writes at exit. */
export class TraceFileWriter {
	readonly #fd: number;
	#buffer = "";
	#first = true;
	#closed = false;
	#failed = false;

	constructor(path: string) {
		this.#fd = openSync(path, "wx", 0o600);
		try {
			writeFileSync(this.#fd, "[\n");
		} catch (error) {
			closeSync(this.#fd);
			throw error;
		}
	}

	/** Buffer an envelope; closed or failed writers ignore subsequent observations. */
	write(event: TraceEvent): void {
		if (this.#closed || this.#failed) return;
		this.#buffer += `${this.#first ? "" : ","}${JSON.stringify(event)}\n`;
		this.#first = false;
		if (this.#buffer.length >= FLUSH_THRESHOLD_CODE_UNITS) this.flush();
	}

	/** Write the pending batch; an IO failure fences later writes without escaping. */
	flush(): void {
		if (this.#closed || this.#failed || this.#buffer === "") return;
		try {
			writeFileSync(this.#fd, this.#buffer);
		} catch {
			this.#recordFailure();
		}
		this.#buffer = "";
	}

	/** Flush and close once; write failures warn and leave an incomplete array. */
	close(): void {
		if (this.#closed) return;
		this.flush();
		try {
			if (!this.#failed) writeFileSync(this.#fd, "]\n");
		} catch {
			this.#recordFailure();
		} finally {
			this.#closed = true;
			closeSync(this.#fd);
		}
	}

	#recordFailure(): void {
		if (this.#failed) return;
		this.#failed = true;
		try {
			// A fixed fd-2 write cannot recurse via tracing or emit an asynchronous stream error.
			writeSync(2, "Trace recording failed; trace file may be incomplete.\n");
		} catch {
			// Diagnostics must not interrupt the instrumented work, even with unavailable stderr.
		}
	}
}

/**
 * Sample excess interval drift; the returned cleanup stops the unref'd timer. A tick without a
 * stall only starts the next recorder interval: span identities are listed when a stall is emitted.
 */
export function startStallDetector(recorder: TraceRecorder, thresholdMs = 50): () => void {
	const intervalMs = 25;
	let previous = performance.now();
	recorder.beginInterval();

	const timer = setInterval(() => {
		const now = performance.now();
		const drift = now - previous - intervalMs;
		if (drift >= thresholdMs) {
			const names = recorder.intervalSpans().map((span) => `${span.cat}:${span.name}#${span.id}`);
			recorder.write({
				name: "event_loop_stall",
				cat: "stalls",
				ph: "X",
				tid: 1,
				ts: traceNow() - Math.round(drift * 1000),
				dur: Math.round(drift * 1000),
				args: { openSpans: names.join(", ") },
			});
		}
		previous = now;
		recorder.beginInterval();
	}, intervalMs);
	timer.unref();
	return () => clearInterval(timer);
}

/** One process-recorder lease; the last close releases signals, timers and the file. */
export interface ProcessTrace {
	readonly path: string;
	/** Explicit diagnostic trigger, equivalent to SIGURG; never starts a listening inspector. */
	toggleCpuProfile(): void;
	/** Await disposal before terminating when a CPU capture is active. */
	close(): void | Promise<void>;
}

interface ProcessCapture extends ProcessTrace {
	readonly directory: string;
	readonly processName: string;
	owners: number;
}
let capture: ProcessCapture | undefined;

/** Acquire the one process writer. Matching hosts share it; conflicting destinations throw. */
export function startProcessTrace(directory: string, processName: string): ProcessTrace {
	if (capture?.owners === 0) throw new Error("Process tracing is closing");
	const canonical = resolve(directory);
	if (capture === undefined)
		capture = {
			...openProcessTrace(canonical, processName),
			directory: canonical,
			processName,
			owners: 0,
		};
	if (capture.directory !== canonical || capture.processName !== processName)
		throw new Error("Process tracing already uses another destination or name");
	const owner = capture;
	owner.owners++;
	let closed = false;
	let closing: void | Promise<void>;
	return {
		path: owner.path,
		toggleCpuProfile: () => {
			if (!closed) owner.toggleCpuProfile();
		},
		close() {
			if (closed) return closing;
			closed = true;
			if (--owner.owners === 0) {
				const pending = owner.close();
				if (pending !== undefined) {
					closing = pending.then(() => {
						capture = undefined;
					});
					return closing;
				}
				capture = undefined;
			}
		},
	};
}

/** Open the trace file and start sampling. SIGUSR2 heap snapshots are not tracing: see `installHeapSnapshotSignal`. */
function openProcessTrace(directory: string, processName: string): ProcessTrace {
	mkdirSync(directory, { recursive: true });
	const stem = `${new Date().toISOString().replaceAll(/[:.]/g, "-")}_${process.pid}`;
	let path: string;
	let writer: TraceFileWriter;
	for (let suffix = 0; ; suffix++) {
		path = join(directory, `${stem}${suffix === 0 ? "" : `-${suffix}`}.trace.json`);
		try {
			writer = new TraceFileWriter(path);
			break;
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		}
	}
	const recorder = new TraceRecorder((event) => writer.write(event), process.pid, {
		foldBelowMicros: FOLD_BELOW_MICROS,
	});
	const restore = installTracer(recorder);
	recorder.write({ name: "process_name", cat: "metadata", ph: "M", args: { name: processName } });
	const stopStalls = startStallDetector(recorder);
	const stopResources = startResourceSampler(recorder);
	const flush = setInterval(() => writer.flush(), PROCESS_FLUSH_INTERVAL_MS);
	flush.unref();
	const cpu = new CpuProfileCapture(path, recorder);
	const toggleCpu = (): void => cpu.toggle();
	const removeCpuSignal = installSignal("SIGURG", toggleCpu);
	let closed = false;
	let closing: Promise<void> | undefined;
	const closeWriter = (): void => {
		process.off("exit", exit);
		try {
			recorder.flush();
			writer.close();
		} catch {
			process.stderr.write("Trace close failed.\n");
		}
	};
	const close = (): void | Promise<void> => {
		if (closed) return closing;
		closed = true;
		stopStalls();
		stopResources();
		clearInterval(flush);
		removeCpuSignal();
		const profile = cpu.close();
		restore();
		if (profile !== undefined) {
			closing = profile.then(closeWriter);
			return closing;
		}
		closeWriter();
	};
	// Exit cannot await inspector responses; explicit disposal saves profiles, exit only saves timing.
	const exit = closeWriter;
	process.on("exit", exit);
	return { path, close, toggleCpuProfile: toggleCpu };
}

/** Unix diagnostic signals are absent on Windows; unsupported runtimes keep tracing usable. */
function installSignal(signal: NodeJS.Signals, handler: () => void): () => void {
	if (process.platform === "win32") return () => {};
	try {
		process.on(signal, handler);
		return () => {
			process.off(signal, handler);
		};
	} catch {
		process.stderr.write("Profiling signal unavailable.\n");
		return () => {};
	}
}

/** Every tenth resource sample (the first included) carries the memory gauges. */
const MEMORY_SAMPLE_EVERY = 10;

/**
 * Process CPU deltas once per second, with byte gauges on every tenth sample: reading memory costs
 * far more than reading CPU, and gauges move slowly. It is also when the recorder writes its
 * tallies. No timer or allocation exists without a recorder owner.
 */
function startResourceSampler(recorder: TraceRecorder): () => void {
	let previousCpu = process.cpuUsage();
	let previousAt = performance.now();
	let samples = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		const cpu = process.cpuUsage();
		const memory = samples++ % MEMORY_SAMPLE_EVERY === 0 ? process.memoryUsage() : undefined;
		recorder.counter("process.resources", "resources", {
			cpuUserMs: (cpu.user - previousCpu.user) / 1000,
			cpuSystemMs: (cpu.system - previousCpu.system) / 1000,
			durationMs: now - previousAt,
			...(memory === undefined
				? {}
				: {
						rssBytes: memory.rss,
						heapUsedBytes: memory.heapUsed,
						heapTotalBytes: memory.heapTotal,
						externalBytes: memory.external,
					}),
		});
		previousCpu = cpu;
		previousAt = now;
		recorder.flush();
	}, 1000);
	timer.unref();
	return () => clearInterval(timer);
}
