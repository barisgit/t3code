/**
 * Memoizes `build`: it runs on the first call and every call returns that result. Schemas are
 * built this way so importing the package constructs none; a `build` that throws is retried.
 */
export function once<T>(build: () => T): () => T {
	let cell: { value: T } | undefined;

	return () => {
		cell ??= { value: build() };
		return cell.value;
	};
}
