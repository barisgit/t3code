/** Creates a time-ordered UUIDv7 with Web Crypto; the id conveys no storage ownership. */
export function createUuidV7(): string {
	const bytes = new Uint8Array(16);
	globalThis.crypto.getRandomValues(bytes);

	// UUIDv7 layout: a big-endian 48-bit millisecond timestamp leads, so ids are time-ordered.
	let time = Date.now();
	for (let index = 5; index >= 0; index--) {
		bytes[index] = time & 0xff;
		time = Math.floor(time / 0x100);
	}
	// Version 7 nibble and RFC 4122 variant bits.
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

	const hex = bytesToHex(bytes);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(
		16,
		20,
	)}-${hex.slice(20)}`;
}

function bytesToHex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}
