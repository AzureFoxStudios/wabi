/**
 * What stands between the edges of the window and the page in the middle, each on the side somebody chose for it.
 * From the edge inwards: the server rail, the strip of stubs with the panel pinned beside it, the channel list.
 * The rail is outermost, so it stays where it is while panels come and go.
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

/** How far in from its edge of the window the strip of stubs begins: past the server rail, when both are on one side. */
export function stubsInset({ rail, stubs }: FrameParts): number {
	return rail.side === stubs.side ? rail.width : 0;
}

/** How far in from its edge of the window the channel list begins: past the rail and the strip. Its grip is measured from there. */
export function channelsInset({ rail, channels, stubs }: FrameParts): number {
	return [rail, stubs].reduce((sum, part) => sum + (part.side === channels.side ? part.width : 0), 0);
}
