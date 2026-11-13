import { jsonProtocolValue, type ProtocolValue } from "../primitives/values";

/**
 * The `details` of a send failure for queued input that left the Session undelivered, at
 * `sequence` in the Session's submission order (`ReturnedInput.sequence`). `not_delivered` carries
 * it, and so does any other failure that discarded the input, such as a failed turn, beside its own
 * code and message.
 */
export function inputSequenceDetails(sequence: number): ProtocolValue {
	return jsonProtocolValue({ sequence });
}

/** The place in submission order a send failure names, when it names one. */
export function inputSequence(details: ProtocolValue | undefined): number | undefined {
	if (details?.type !== "json") return undefined;
	const { value } = details;
	if (typeof value !== "object" || value === null || !("sequence" in value)) return undefined;
	return typeof value.sequence === "number" ? value.sequence : undefined;
}
