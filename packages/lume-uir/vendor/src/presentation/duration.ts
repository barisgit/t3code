/** How `durationLabel` reads a duration. */
export interface DurationLabelOptions {
	/**
	 * The duration of something still running, as a clock that counts it shows it: tenths keep
	 * their decimal on whole seconds (`3.0s`, `0.0s`), so the label changes width only where it
	 * gains a digit or a unit (`9.9s` to `10.0s`, `9m59s` to `10m00s`). Renderers redraw a clock in
	 * place while its width holds. Minutes and hours read as settled ones.
	 */
	readonly live?: boolean;
}

/**
 * The one duration format clients show and extensions write, live or settled: tenths of a second
 * under a minute (0.4s, 7.8s, 12s; a live clock writes 12.0s), then minutes and seconds (1m05s,
 * 59m59s), then hours and minutes (1h02m). It truncates rather than rounds, so a running time never
 * runs ahead of the label it settles with. Negative input (clock skew) reads 0s (0.0s live).
 */
export function durationLabel(ms: number, options: DurationLabelOptions = {}): string {
	const tenths = Math.max(0, Math.floor(ms / 100));
	if (tenths < 600)
		return options.live === true ? `${(tenths / 10).toFixed(1)}s` : `${tenths / 10}s`;

	const totalSeconds = Math.floor(tenths / 10);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;

	if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
	return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}
