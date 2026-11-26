// Framed stdio: newline-delimited frames over a process's standard input and output, the framing
// a native client already speaks to the app protocol's `protocol` command. Stdout carries frames
// only; diagnostics go to stderr. Node APIs only, so it runs on Bun and Node.
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { type Connection, streamConnection } from "./connection";
import type { Request, Response } from "./frames";
import { type TransportLimits, wireLimits } from "./limits";

/** The process `spawnStdio` started, for a caller that bounds its life. */
export interface StdioProcess {
	/** Its id, absent when it could not start. */
	readonly pid: number | undefined;
	/** Sends `signal` to this process alone; false once it has exited or could not start. */
	kill(signal?: NodeJS.Signals): boolean;
	/** Resolves once it has exited, or could not start, with its exit code (`null` for a signal). */
	readonly exited: Promise<number | null>;
}

/**
 * The connection a served process has on its own stdin and stdout. Stdout carries frames only, so
 * the reason this end states when it closes the connection is written to stderr.
 */
export function processStdio<F = Request | Response>(
	options: Partial<TransportLimits> = {},
): Connection<F> {
	const limits = wireLimits(options);
	const connection = streamConnection<F>(
		{
			readable: Readable.toWeb(process.stdin) as NodeReadableStream<Uint8Array>,
			writable: Writable.toWeb(process.stdout),
		},
		limits,
	);
	return {
		...connection,
		protected: true,
		close(stated) {
			if (stated !== undefined) process.stderr.write(`${stated.reason}\n`);
			return connection.close(stated);
		},
	};
}

/**
 * Starts `command` and connects to its stdio. The child's stderr is passed through. Closing the
 * connection ends the child's stdin, which a served process reads as its client leaving; the child
 * is not killed, so it can finish what it was writing. `process` is the child, for a caller that
 * must bound how long it lives.
 */
export function spawnStdio<F = Request | Response>(
	command: readonly [string, ...string[]],
	options: Partial<TransportLimits> = {},
): Connection<F> & { readonly process: StdioProcess } {
	const limits = wireLimits(options);
	const [file, ...args] = command;
	const child = spawn(file, args, { stdio: ["pipe", "pipe", "inherit"] });
	const connection = streamConnection<F>(
		{
			readable: Readable.toWeb(child.stdout) as NodeReadableStream<Uint8Array>,
			writable: Writable.toWeb(child.stdin),
		},
		limits,
	);
	const exited = new Promise<number | null>((resolve) => {
		child.once("exit", (code) => resolve(code));
		child.once("error", () => resolve(null));
	});
	child.once("error", () => {
		// A command that cannot start ends the connection; its callers see it closed.
		connection.close().catch(() => undefined);
	});
	const stdioProcess: StdioProcess = {
		pid: child.pid,
		kill: (signal) => child.exitCode === null && child.signalCode === null && child.kill(signal),
		exited,
	};
	return { ...connection, protected: true, process: stdioProcess };
}
