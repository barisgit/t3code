/**
 * A lazy own-data view for first-error validation. No getter is invoked and no container is
 * copied eagerly: a failure near the root must not inspect an unrelated large payload.
 * Empty shadow targets also support frozen source properties without Proxy invariant failures.
 * The caller must check the original value is plain JSON before accepting it.
 */
export function schemaInput(value: unknown): unknown {
	const seen = new WeakMap<object, object>();
	const view = (source: unknown): unknown => {
		if (typeof source !== "object" || source === null) return source;
		const known = seen.get(source);
		if (known !== undefined) return known;

		const target = Array.isArray(source) ? [] : (Object.create(null) as object);
		const own = (key: string | symbol): PropertyDescriptor | undefined => {
			const descriptor = Object.getOwnPropertyDescriptor(source, key);
			return descriptor?.enumerable === true &&
				Object.hasOwn(descriptor, "value") &&
				descriptor.value !== undefined
				? descriptor
				: undefined;
		};
		const proxy = new Proxy(target, {
			has(_target, key) {
				return own(key) !== undefined;
			},
			get(_target, key) {
				if (Array.isArray(source) && key === "length") return source.length;
				return view(own(key)?.value);
			},
			ownKeys() {
				return Reflect.ownKeys(source).filter(
					(key) => (key === "length" && Array.isArray(source)) || own(key) !== undefined,
				);
			},
			getOwnPropertyDescriptor(_target, key) {
				if (Array.isArray(source) && key === "length")
					return Reflect.getOwnPropertyDescriptor(target, key);
				const descriptor = own(key);
				return descriptor === undefined
					? undefined
					: {
							configurable: true,
							enumerable: true,
							writable: false,
							value: view(descriptor.value),
						};
			},
		});
		seen.set(source, proxy);
		return proxy;
	};
	return view(value);
}
