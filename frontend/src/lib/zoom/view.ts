/**
 * Where a thing stands in its frame when somebody looks at it closely: a drawing, a board, a picture.
 * Only sums here. What the hand does is in `gestures.ts`.
 */
export interface Spot { x: number; y: number }

/** `scale` times as large as the thing is by itself, its corner at `x`, `y` of the frame. */
export interface View { scale: number; x: number; y: number }

/** What was under `from` is under `to` now, and everything is `factor` times as large. */
export interface Step { factor: number; from: Spot; to: Spot }

export interface Limits { least: number; most: number }

/** At a limit it only moves: the spot stays under the hand and nothing slides away. */
export function stepped(view: View, step: Step, limits: Limits): View {
	const scale = Math.min(limits.most, Math.max(limits.least, view.scale * step.factor));
	const grown = scale / view.scale;
	return {
		scale,
		x: step.to.x - (step.from.x - view.x) * grown,
		y: step.to.y - (step.from.y - view.y) * grown
	};
}

/** The frame, and where the thing stands in it at scale 1. */
export interface Room { width: number; height: number; rest: { x: number; y: number; width: number; height: number } }

function alongOne(corner: number, scale: number, frame: number, restAt: number, restSize: number): number {
	const size = restSize * scale;
	// It fits: back around the middle it had. It does not: no gap opens at an edge.
	if (size <= frame) return restAt + (restSize - size) / 2;
	return Math.min(0, Math.max(frame - size, corner));
}

/** Never pushed out of sight. */
export function keptInSight(view: View, room: Room): View {
	return {
		scale: view.scale,
		x: alongOne(view.x, view.scale, room.width, room.rest.x, room.rest.width),
		y: alongOne(view.y, view.scale, room.height, room.rest.y, room.rest.height)
	};
}
