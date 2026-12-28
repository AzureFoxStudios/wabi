/** The posts that came in and were not seen yet; `slideInWhenSeen` takes one out when it plays. */
export type Arrivals = Set<string>;

/**
 * Tells what came in while a list was on screen from what was there when it was opened, so that only
 * news slides in. `place` names the list (this room, this thread); `null` ids mean it is not loaded.
 */
export function watchArrivals(): (place: string, ids: readonly string[] | null) => Arrivals {
	let at: string | null = null;
	let known = new Set<string>();
	let arrived: Arrivals = new Set();
	return (place, ids) => {
		if (place !== at) {
			at = null;
			known = new Set();
			if (arrived.size) arrived = new Set();
		}
		if (!ids) return arrived;
		if (at === null) {
			at = place;
			known = new Set(ids);
			return arrived;
		}
		const fresh = ids.filter((id) => !known.has(id));
		if (fresh.length) {
			for (const id of fresh) known.add(id);
			arrived = new Set([...arrived, ...fresh]);
		}
		return arrived;
	};
}
