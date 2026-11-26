// A concept's lifecycle declared as data: its states, and for each state the state each event moves
// it to. A fold keeps a concept's state as a tagged union whose tag is one of the machine's states,
// and moves it only through `next`, so what a state may follow is read in one table rather than
// spread across flags. An event the table does not list for the current state is illegal there: a
// reader keeps the last valid state and marks it degraded rather than throw (`Degraded`).

/** For each state, the state each event it allows moves it to. */
export type Transitions<S extends string, E extends string> = {
	readonly [State in S]: { readonly [Event in E]?: S };
};

/** A declared state machine: its name and its transition table. */
export interface Machine<S extends string, E extends string> {
	readonly name: string;
	readonly transitions: Transitions<S, E>;
}

/**
 * What a reader kept when an event was illegal in the state it was in: the machine, that state and
 * the event, and where the event stood in its stream.
 */
export interface Degraded {
	readonly machine: string;
	readonly state: string;
	readonly event: string;
	readonly at?: string;
}

/**
 * Declares a machine. Every state an event moves to must itself be listed: a target missing from
 * the table does not type-check.
 */
export function machine<const S extends string, const E extends string>(
	name: string,
	transitions: Transitions<S, E>,
): Machine<S, E> {
	return Object.freeze({ name, transitions: Object.freeze(transitions) });
}

/**
 * The state `event` moves `from` to, or undefined where the machine does not allow it. States and
 * events come from a stream at run time, so only the table's own keys count, never what its objects
 * inherit (`constructor`, `toString`).
 */
export function next<S extends string, E extends string>(
	declared: Machine<S, E>,
	from: S,
	event: E,
): S | undefined {
	const { transitions } = declared;
	if (!Object.hasOwn(transitions, from)) return undefined;
	const row = transitions[from];
	return Object.hasOwn(row, event) ? row[event] : undefined;
}

/** Whether `state` allows no event: nothing moves a concept on from it. */
export function isFinal<S extends string, E extends string>(
	declared: Machine<S, E>,
	state: S,
): boolean {
	return Object.keys(declared.transitions[state]).length === 0;
}

/** The record of `event` refused in `state`. */
export function degraded<S extends string, E extends string>(
	declared: Machine<S, E>,
	state: S,
	event: E,
	at?: string,
): Degraded {
	return { machine: declared.name, state, event, ...(at === undefined ? {} : { at }) };
}
