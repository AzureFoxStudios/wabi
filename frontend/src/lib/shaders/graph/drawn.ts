/** Pictures that a Godot file holds as numbers: a run of colours, or a curve. */
import { isMade, numbers, pieceOf, type Piece, type Tres } from './readTres';

/** In rows from the top, four numbers for each point. Curves go beyond 0 and 1, so theirs are no bytes. */
export interface Drawn { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> | Float32Array<ArrayBuffer> }

const LONG = 256;

export function drawn(tres: Tres, piece: Piece): Drawn | undefined {
	const inside = (name: string) => pieceOf(tres, piece.has.get(name));
	if (piece.type === 'GradientTexture1D' || piece.type === 'GradientTexture' || piece.type === 'GradientTexture2D') {
		const color = gradient(inside('gradient')), flat = piece.type !== 'GradientTexture2D', width = flat ? LONG : 128, height = flat ? 1 : 128;
		const fill = Number(piece.has.get('fill') ?? 0), again = Number(piece.has.get('repeat') ?? 0);
		const [fromX, fromY] = numbers(piece.has.get('fill_from')) ?? [0, 0], [toX, toY] = numbers(piece.has.get('fill_to')) ?? [1, 0];
		const wayX = toX - fromX, wayY = toY - fromY, long = wayX * wayX + wayY * wayY || 1e-9, data = new Uint8ClampedArray(width * height * 4);
		for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
			const right = x / (width - 1) - fromX, down = flat ? 0 : y / (height - 1) - fromY;
			let at = flat ? x / (width - 1) : fill === 0 ? (right * wayX + down * wayY) / long : (fill === 1 ? Math.hypot(right, down) : Math.max(Math.abs(right), Math.abs(down))) / Math.sqrt(long);
			if (again === 1) at -= Math.floor(at);
			else if (again === 2) { at = Math.abs(at) % 2; if (at > 1) at = 2 - at; }
			data.set(color(at).map((one) => one * 255), (y * width + x) * 4);
		}
		return { width, height, data };
	}
	const curves = piece.type === 'CurveTexture' ? ['curve', 'curve', 'curve'] : piece.type === 'CurveXYZTexture' ? ['curve_x', 'curve_y', 'curve_z'] : null;
	if (!curves) return undefined;
	const heights = curves.map((name) => curve(inside(name))), data = new Float32Array(LONG * 4).fill(1);
	for (let x = 0; x < LONG; x++) data.set(heights.map((height) => height(x / (LONG - 1))), x * 4);
	return { width: LONG, height: 1, data };
}

/** The colour at a place from 0 to 1. */
function gradient(piece: Piece | null): (at: number) => number[] {
	const places = numbers(piece?.has.get('offsets')) ?? [0, 1], colors = numbers(piece?.has.get('colors')) ?? [0, 0, 0, 1, 1, 1, 1, 1], steps = Number(piece?.has.get('interpolation_mode') ?? 0) === 1;
	const points = places.map((at, n) => ({ at, color: [0, 1, 2, 3].map((part) => colors[n * 4 + part] ?? 1) })).sort((a, b) => a.at - b.at);
	if (!points.length) return () => [0, 0, 0, 1];
	return (at) => {
		const next = points.findIndex((point) => point.at > at);
		if (next === 0) return points[0].color;
		if (next < 0) return points.at(-1)!.color;
		const [a, b] = [points[next - 1], points[next]], part = steps ? 0 : (at - a.at) / (b.at - a.at);
		return a.color.map((one, n) => one + (b.color[n] - one) * part);
	};
}

/** How high a curve is at a place from 0 to 1. Each point says how steeply it is left and reached. */
function curve(piece: Piece | null): (at: number) => number {
	const given = piece?.has.get('_data'), points: { x: number; y: number; comes: number; goes: number }[] = [];
	if (Array.isArray(given)) for (let n = 0; n + 2 < given.length; n += 5) {
		const at = isMade(given[n]) ? numbers(given[n]) : null;
		if (at) points.push({ x: at[0], y: at[1], comes: Number(given[n + 1]) || 0, goes: Number(given[n + 2]) || 0 });
	}
	points.sort((a, b) => a.x - b.x);
	if (!points.length) return () => 0;
	return (at) => {
		const next = points.findIndex(({ x }) => x > at);
		if (next === 0) return points[0].y;
		if (next < 0) return points.at(-1)!.y;
		const a = points[next - 1], b = points[next], long = b.x - a.x, t = (at - a.x) / long, rest = 1 - t;
		return rest ** 3 * a.y + 3 * rest * rest * t * (a.y + (long / 3) * a.goes) + 3 * rest * t * t * (b.y - (long / 3) * b.comes) + t ** 3 * b.y;
	};
}
