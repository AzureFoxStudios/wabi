/** Small sums for the speed check. */
export function quantile(list, part) {
	const sorted = [...list].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))];
}
export const median = list => { const sorted = [...list].sort((a, b) => a - b), at = sorted.length >> 1; return sorted.length % 2 ? sorted[at] : (sorted[at - 1] + sorted[at]) / 2; };

/**
 * Slower or faster only when no round of one version reaches into the rounds of the
 * other, and the step between them is larger than the wider of the two spreads.
 */
export function judge({ old, new: next, higherIsBetter }) {
	if (!old.length || !next.length) return 'nothing to compare with';
	if (old.length < 3 || next.length < 3) return 'too few rounds';
	const [was, now] = [old, next].map(rounds => rounds.map(round => round.middle));
	const spread = Math.max(...[was, now].map(list => Math.max(...list) - Math.min(...list)));
	const step = median(now) - median(was);
	const apart = Math.min(...now) > Math.max(...was) || Math.max(...now) < Math.min(...was);
	if (!apart || Math.abs(step) <= spread) return 'no difference beyond the spread';
	const percent = `${Math.abs(step / median(was) * 100).toFixed(0)} %`;
	return (step > 0) === Boolean(higherIsBetter) ? `better by ${percent}` : `WORSE by ${percent}`;
}
