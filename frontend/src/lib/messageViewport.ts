export type ScrollMetrics = {
	scrollHeight: number;
	scrollTop: number;
	clientHeight: number;
};

export const MESSAGE_BOTTOM_FOLLOW_THRESHOLD_PX = 128;

/**
 * True when a conversation viewport is close enough to the newest message that
 * incoming messages may safely keep it pinned to the bottom.
 *
 * Reading history is deliberate state: once the user moves farther away than
 * this threshold, new messages must not steal their scroll position.
 */
export function isNearMessageBottom(
	metrics: ScrollMetrics,
	threshold = MESSAGE_BOTTOM_FOLLOW_THRESHOLD_PX
): boolean {
	const scrollHeight = Number.isFinite(metrics.scrollHeight) ? Math.max(0, metrics.scrollHeight) : 0;
	const scrollTop = Number.isFinite(metrics.scrollTop) ? Math.max(0, metrics.scrollTop) : 0;
	const clientHeight = Number.isFinite(metrics.clientHeight) ? Math.max(0, metrics.clientHeight) : 0;
	const distance = Math.max(0, scrollHeight - scrollTop - clientHeight);
	return distance <= Math.max(0, threshold);
}

/** How far down each conversation has been read since it last stood at its newest message. */
const readTo = new WeakMap<object, number>();
/** How long each conversation was when its newest message was shown, or when `hasGrown` was last asked. */
const lengths = new WeakMap<object, number>();

/** Put a conversation at its newest message. */
export function showNewest(viewport: HTMLElement): void {
	viewport.scrollTop = viewport.scrollHeight;
	readTo.set(viewport, viewport.scrollTop + viewport.clientHeight);
	lengths.set(viewport, viewport.scrollHeight);
}

/** Has it got longer since? On the way to another room both rooms count, until the new one's end is shown. */
export function hasGrown(viewport: HTMLElement): boolean {
	const now = viewport.scrollHeight;
	const grown = now > (lengths.get(viewport) ?? now);
	lengths.set(viewport, now);
	return grown;
}

/**
 * Asked after every scroll: is the newest message still followed? That ends when the reader goes up.
 * A picture that has just got its height puts the end further away as well, but nobody has moved.
 */
export function stillFollows(
	viewport: ScrollMetrics,
	following: boolean,
	threshold = MESSAGE_BOTTOM_FOLLOW_THRESHOLD_PX
): boolean {
	const bottom = viewport.scrollTop + viewport.clientHeight;
	const before = readTo.get(viewport) ?? Infinity;
	// A conversation that got shorter cannot have been read further than to its end.
	readTo.set(viewport, Math.min(Math.max(before, bottom), viewport.scrollHeight));
	return isNearMessageBottom(viewport, threshold) || (following && before - bottom <= threshold);
}
