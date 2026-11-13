import { jsonProtocolValue, type ProtocolValue } from "../primitives/values";

/**
 * The `details` of a `session_active` failure whose lock file records the process that holds the
 * Session, as the lock file records it: advisory, since only the kernel lock decides ownership.
 */
export function lockOwnerDetails(ownerPid: number): ProtocolValue {
	return jsonProtocolValue({ ownerPid });
}

/** The process a `session_active` failure names as the Session's holder, when it names one. */
export function lockOwner(details: ProtocolValue | undefined): number | undefined {
	if (details?.type !== "json") return undefined;
	const { value } = details;
	if (typeof value !== "object" || value === null || !("ownerPid" in value)) return undefined;
	return typeof value.ownerPid === "number" ? value.ownerPid : undefined;
}
