/** SQLite in a Durable Object allows 100 bindings per statement, even for
 * reads. Reserve any non-list parameters before allocating the rest. */
export const SQL_BIND_LIMIT = 100;
export function* idBatches(ids: readonly number[], reserve = 0) {
	const size = SQL_BIND_LIMIT - reserve;
	if (!Number.isInteger(reserve) || reserve < 0 || size < 1) throw new RangeError("Invalid SQL binding budget");
	for (let n = 0; n < ids.length; n += size) {
		const chunk = ids.slice(n, n + size);
		yield { chunk, marks: chunk.map(() => "?").join(", ") };
	}
}
