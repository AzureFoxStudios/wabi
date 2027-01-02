/**
 * Seconds in CI of the scripts that take a minute or more; any other counts as 25. They only decide how
 * evenly the parts are filled: a wrong or missing entry costs waiting time, never a check. Each run prints
 * the time of every script.
 */
export const LONG = {
	'weak-line-browser-smoke.mjs': 360,
	'direct-call-walk-browser-smoke.mjs': 310,
	'direct-line-browser-smoke.mjs': 300,
	'private-history-browser-smoke.mjs': 190,
	'model-engine-browser-smoke.mjs': 150,
	'app-tour-browser-smoke.mjs': 150,
	'call-people-browser-smoke.mjs': 140,
	'signed-file-links-browser-smoke.mjs': 130,
	'model-engine-trouble-browser-smoke.mjs': 120,
	'workspace-browser-smoke.mjs': 110,
	'dm-call-camera-browser-smoke.mjs': 100,
	'change-picture-browser-smoke.mjs': 90,
	'first-steps-browser-smoke.mjs': 90,
	'first-visit-browser-smoke.mjs': 90,
	'older-messages-browser-smoke.mjs': 90,
	'sign-out-browser-smoke.mjs': 90,
	'call-devices-browser-smoke.mjs': 80,
	'owner-setup-browser-smoke.mjs': 70,
	'whiteboard-paint-browser-smoke.mjs': 70,
	'dm-friends-end-to-end.mjs': 60,
	'member-ai-browser-smoke.mjs': 60,
	'my-ai-browser-smoke.mjs': 60,
	'rules-overview-browser-smoke.mjs': 60
};
export const seconds = name => LONG[name] ?? 25;

/**
 * One of several parts, so that several machines can share the browser checks: '2/4' is the second of
 * four. The longest script goes first, each to the part with the least to do so far. Together the parts
 * hold each name exactly once. Null when `which` makes no sense.
 */
export function partOf(names, which) {
	const [, part, parts] = /^(\d+)\/(\d+)$/.exec(which)?.map(Number) ?? [];
	if (!(part >= 1 && part <= parts)) return null;
	const shares = Array.from({ length: parts }, () => ({ total: 0, names: [] }));
	for (const name of [...names].sort((a, b) => seconds(b) - seconds(a))) {
		const share = shares.reduce((least, next) => (next.total < least.total ? next : least));
		share.total += seconds(name);
		share.names.push(name);
	}
	return shares[part - 1].names;
}
