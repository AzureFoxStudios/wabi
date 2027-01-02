/**
 * What stands between the edges of the window and the page in the middle: the server rail, the channel list and
 * the strip of stubs, each on the side somebody chose for it.
 */
export type FrameSide = 'left' | 'right';

/** How wide the server rail is at each "Server rail" choice (server-rail.css). */
export const SERVER_RAIL_WIDTHS = { full: 84, 'icons-only': 48, hidden: 0 } as const;

export interface FrameParts {
	/** The server rail; 0 while it isn't shown. */
	rail: { side: FrameSide; width: number };
	/** The channel list. */
	channels: { side: FrameSide; width: number };
	/** The strip of stubs, with what is pinned beside it. */
	stubs: { side: FrameSide; width: number };
}

/** How far in from each edge of the window the page in the middle begins. */
export function stageInsets(parts: FrameParts): Record<FrameSide, number> {
	const inset = { left: 0, right: 0 };
	for (const part of Object.values(parts)) inset[part.side] += part.width;
	return inset;
}

/**
 * How far in from an edge of the window the channel list begins, or would begin: past the strip of stubs and then
 * the server rail. Its grip is measured from there, and the list of servers opens there.
 */
export function channelsInset({ rail, channels, stubs }: FrameParts, side: FrameSide = channels.side): number {
	return [rail, stubs].reduce((sum, part) => sum + (part.side === side ? part.width : 0), 0);
}
