import type { FiniteOperationName, OperationMap, OperationResult } from "@repo/protocol";
import type { FakeAnswer, FakeOutcome } from "./outcome";

/** The input of a finite operation. */
export type Input<TOperation extends FiniteOperationName> = OperationMap[TOperation]["input"];
/** How the fake answers a finite operation. */
export type Answer<TOperation extends FiniteOperationName> = FakeAnswer<
	OperationResult<TOperation>
>;
/** What a finite operation settles to. */
export type Outcome<TOperation extends FiniteOperationName> = FakeOutcome<
	OperationResult<TOperation>
>;

/** Finite operation handlers by name; a request for any other operation fails `unsupported_operation`. */
export type OperationHandlers = {
	readonly [TOperation in FiniteOperationName]?: (input: Input<TOperation>) => Answer<TOperation>;
};
