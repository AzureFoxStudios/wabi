/** Stable ordering across the popup, search results, and emoji grids. Smaller is better. */
export function matchRank(query: string, words: readonly string[]): number {
	if (!query) return 0;
	let best = Infinity;
	for (const word of words) {
		if (word === query) return 0;
		if (word.startsWith(query)) best = 1;
		else if (best > 1 && word.includes(query)) best = 2;
	}
	return best;
}

/** Score each entry once. Apply limits only after exact matches have had a chance to win. */
export function ranked<T>(entries: readonly T[], score: (item: T) => number, limit = Infinity): T[] {
	const buckets = new Map<number, T[]>();
	for (const item of entries) {
		const rank = score(item);
		if (!Number.isFinite(rank)) continue;
		const bucket = buckets.get(rank);
		if (!bucket) buckets.set(rank, [item]);
		else if (bucket.length < limit) bucket.push(item);
	}
	const result: T[] = [];
	for (const rank of [...buckets.keys()].sort((a, b) => a - b)) {
		for (const item of buckets.get(rank)!) {
			if (result.length >= limit) return result;
			result.push(item);
		}
	}
	return result;
}

export function valueMatches(query: string, choices: readonly string[], limit: number) {
	const typed = query.trim().toLocaleLowerCase();
	const matches = ranked([...new Set(choices)], value => value
		? matchRank(typed, [value.toLocaleLowerCase()]) : Infinity, limit);
	// A complete value leaves Enter with its form.
	return matches.length === 1 && matches[0] === query ? [] : matches;
}
