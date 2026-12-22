// A fold runtime any layer can load: versioned folds whose state one process saves and another
// carries on, concepts' lifecycles declared as data, and the subscription frontends adapt. It loads
// only `@repo/data`, so a host, a client and a script run the same fold code.

export {
	type Fold,
	type Folder,
	type FoldPage,
	type FoldWindow,
	folder,
	SNAPSHOT_VERSION,
	type Snapshot,
} from "./fold";
export {
	type Degraded,
	degraded,
	isFinal,
	type Machine,
	machine,
	next,
	type Transitions,
} from "./machine";
export { type Watch, type Watcher, watch } from "./watch";
