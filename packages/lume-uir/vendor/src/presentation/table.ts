import type { JsonObject, JsonValue, TableColumn } from "../model/types";

/**
 * The cell of `row` under a column `key`, or `undefined` when the row has none. Column keys are
 * publisher strings, so a key such as `constructor` or `toString` reads only the row's own value,
 * never one the row inherits.
 */
export function tableCell(row: JsonObject, key: string): JsonValue | undefined {
	return Object.hasOwn(row, key) ? row[key] : undefined;
}

/**
 * The edge the cells of `column` line up on: its `align`, else the end when every present cell is
 * a number and at least one is, so digits line up, and the start for anything else.
 */
export function columnAlignment(column: TableColumn, rows: readonly JsonObject[]): "start" | "end" {
	if (column.align !== undefined) return column.align;
	const cells = rows.map((row) => tableCell(row, column.key));
	return cells.some((cell) => typeof cell === "number") &&
		cells.every((cell) => cell == null || typeof cell === "number")
		? "end"
		: "start";
}
