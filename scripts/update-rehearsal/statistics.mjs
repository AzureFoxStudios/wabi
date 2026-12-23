/** Small sums for the speed check. */
export function quantile(list, part) {
	const sorted = [...list].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))];
}
export const median = list => { const sorted = [...list].sort((a, b) => a - b), at = sorted.length >> 1; return sorted.length % 2 ? sorted[at] : (sorted[at - 1] + sorted[at]) / 2; };

/** How seldom chance alone would put the rounds of one version this far above those of the other (exact rank test, one side). */
export function chance(low, high) {
	const above = (a, b) => a.reduce((sum, x) => sum + b.reduce((part, y) => part + (y > x ? 1 : y === x ? 0.5 : 0), 0), 0);
	const all = [...low, ...high], seen = above(low, high);
	let reach = 0, ways = 0;
	const choose = (from, picked) => {
		if (picked.length === low.length) { ways++; if (above(picked.map(at => all[at]), all.filter((_, at) => !picked.includes(at))) >= seen) reach++; return; }
		for (let at = from; at < all.length; at++) choose(at + 1, [...picked, at]);
	};
	choose(0, []);
	return reach / ways;
}

/**
 * `worse`: every round of the new version lies beyond every round of the old one, by more than the spread.
 * `probably worse`: the rounds overlap, but chance would do this less than once in twenty times, and the step is over 5 %.
 * `cannot tell`: neither, and the rounds lie so far apart that a step of a quarter could hide in them.
 */
export function judge({ old, new: next, higherIsBetter }, part = 'middle') {
	if (!old.length || !next.length) return 'nothing to compare with';
	if (old.length < 3 || next.length < 3) return 'too few rounds';
	const [was, now] = [old, next].map(rounds => rounds.map(round => round[part]));
	const spread = Math.max(...[was, now].map(list => Math.max(...list) - Math.min(...list)));
	const step = median(now) - median(was), size = Math.abs(step / median(was));
	const word = (step > 0) === Boolean(higherIsBetter) ? 'better' : 'WORSE', percent = `${(size * 100).toFixed(0)} %`;
	const apart = Math.min(...now) > Math.max(...was) || Math.max(...now) < Math.min(...was);
	if (apart && Math.abs(step) > spread) return `${word} by ${percent}`;
	if (size > 0.05 && chance(step > 0 ? was : now, step > 0 ? now : was) < 0.05) return `probably ${word} by ${percent}`;
	const middleHalf = list => quantile(list, 0.75) - quantile(list, 0.25);
	return Math.max(middleHalf(was), middleHalf(now)) > median(was) / 4 ? 'cannot tell, the rounds differ too much' : 'same';
}
