import { writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import type { TraceRecorder } from "../index";

const CAPTURE_LIMIT_MS = 60_000;
const MAX_PROFILE_BYTES = 16 * 1024 * 1024;
type CpuStopReason = "signal" | "limit" | "close";

/** One lazy in-process inspector; no listening port or stdin ownership. Bun owns the profiler callbacks. */
export class CpuProfileCapture {
	readonly #path: string;
	readonly #recorder: TraceRecorder;
	#session: Session | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#count = 0;
	#state: "idle" | "starting" | "recording" | "stopping" = "idle";
	#closed = false;
	#completion: Promise<void> | undefined;
	#complete: (() => void) | undefined;
	#stopRequested: CpuStopReason | undefined;

	constructor(path: string, recorder: TraceRecorder) {
		this.#path = path;
		this.#recorder = recorder;
	}

	/** Start lazily or request a stop; closing and already-stopping captures ignore toggles. */
	toggle(): void {
		if (this.#closed || this.#state === "stopping") return;
		if (this.#state !== "idle") {
			this.#stop("signal");
			return;
		}
		this.#completion = new Promise((resolve) => {
			this.#complete = resolve;
		});
		this.#state = "starting";
		try {
			const session = new Session();
			this.#session = session;
			session.connect();
			session.post("Profiler.enable", (error) => {
				if (error) return this.#fail();
				try {
					session.post("Profiler.start", (error) => {
						if (error) return this.#fail();
						this.#state = "recording";
						this.#count++;
						this.#recorder.event("cpu_profile.start", "profiling", "i", { count: this.#count });
						this.#timer = setTimeout(() => this.#stop("limit"), CAPTURE_LIMIT_MS);
						this.#timer.unref();
						if (this.#stopRequested !== undefined) this.#stop(this.#stopRequested);
					});
				} catch {
					this.#fail();
				}
			});
		} catch {
			this.#fail();
		}
	}

	/** Await completion before terminating: inspector callbacks cannot run inside process exit. */
	close(): Promise<void> | undefined {
		if (this.#closed) return this.#completion;
		this.#closed = true;
		this.#stop("close");
		return this.#completion;
	}

	#stop(kind: CpuStopReason): void {
		if (this.#state === "starting") {
			this.#stopRequested = kind;
			return;
		}
		if (this.#state !== "recording" || this.#session === undefined) return;
		this.#state = "stopping";
		clearTimeout(this.#timer);
		this.#recorder.event("cpu_profile.stop", "profiling", "i", { count: this.#count, kind });
		try {
			this.#session.post("Profiler.stop", (error, result) => {
				if (error) return this.#fail();
				try {
					const encoded = JSON.stringify(result.profile);
					if (Buffer.byteLength(encoded) > MAX_PROFILE_BYTES)
						throw new Error("CPU profile exceeds size bound");
					const profilePath = `${this.#path}.${this.#count}.cpuprofile`;
					writeFileSync(profilePath, encoded, { flag: "wx", mode: 0o600 });
					this.#recorder.write({
						name: "cpu_profile.saved",
						cat: "profiling",
						ph: "i",
						s: "t",
						args: { count: this.#count, profilePath },
					});
				} catch {
					this.#fail();
					return;
				}
				this.#release();
			});
		} catch {
			this.#fail();
		}
	}

	#fail(): void {
		this.#recorder.event("cpu_profile.error", "profiling", "i", { count: this.#count });
		process.stderr.write("CPU profile capture failed.\n");
		this.#release();
	}

	#release(): void {
		clearTimeout(this.#timer);
		try {
			this.#session?.disconnect();
		} catch {
			// Disconnect failure must not escape the diagnostic callback or shutdown.
		}
		this.#session = undefined;
		this.#state = "idle";
		this.#stopRequested = undefined;
		this.#complete?.();
		this.#complete = undefined;
		this.#completion = undefined;
	}
}
