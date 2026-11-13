import type { AppState, OperationInput, OperationResult } from "@repo/protocol";
import { failure } from "./outcome";

/** Scriptable app-launch state and answers; no launch is supported until a test supplies them. */
export class FakeAppLaunch {
	state: AppState | undefined;
	launchResult: OperationResult<"app.launch"> | undefined;
	readonly launchInputs: OperationInput<"app.launch">[] = [];
	checkResult: OperationResult<"app.checkLaunch"> | undefined;
	ensureResult: OperationResult<"app.ensureSession"> | undefined;
	readonly ensureInputs: OperationInput<"app.ensureSession">[] = [];

	declare(input: OperationInput<"app.launch">) {
		this.launchInputs.push(input);
		return this.launchResult === undefined
			? failure("unsupported_operation", "launch operations are unavailable")
			: { result: this.launchResult };
	}

	check() {
		return this.checkResult === undefined
			? failure("unsupported_operation", "launch operations are unavailable")
			: { result: this.checkResult };
	}

	ensure(input: OperationInput<"app.ensureSession">) {
		this.ensureInputs.push(input);
		return this.ensureResult === undefined
			? failure("unsupported_operation", "launch operations are unavailable")
			: { result: this.ensureResult };
	}
}
