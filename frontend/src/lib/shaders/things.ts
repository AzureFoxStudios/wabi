/** What a shader can lie on without a model: a ball, a plane and a cube, with corners enough to bend. Made as Godot makes its own. */
export type OwnThing = 'ball' | 'plane' | 'cube';
export const OWN_THINGS: readonly OwnThing[] = ['ball', 'plane', 'cube'];

export interface Mesh {
	position: Float32Array;
	normal: Float32Array;
	/** Where `u` grows, and which way round the third direction goes. */
	tangent: Float32Array;
	uv: Float32Array;
	/** A second place on a picture, which few models have. Without one it is 0 everywhere, as in Godot. */
	uv2?: Float32Array;
	color?: Float32Array;
	index: Uint32Array;
	/** The ball that it fits in. */
	middle: number[];
	radius: number;
	/** Its picture goes around it, and is twice as wide as it is high. */
	wraps?: boolean;
}

type Corner = { at: number[]; out: number[]; along: number[] };
interface Sheet { across: number; down: number; corner: (u: number, v: number) => Corner }

/** Sheets of squares, each from its top left, seen from the outside. */
function sheets(all: Sheet[], radius: number): Mesh {
	const position: number[] = [], normal: number[] = [], tangent: number[] = [], uv: number[] = [], index: number[] = [];
	for (const { across, down, corner } of all) {
		const first = position.length / 3;
		for (let y = 0; y <= down; y++) for (let x = 0; x <= across; x++) {
			const u = x / across, v = y / down, { at, out, along } = corner(u, v);
			position.push(...at); normal.push(...out); tangent.push(...along, 1); uv.push(u, v);
			if (x === across || y === down) continue;
			const a = first + y * (across + 1) + x, c = a + across + 1;
			index.push(a, c, a + 1, a + 1, c, c + 1);
		}
	}
	return { position: Float32Array.from(position), normal: Float32Array.from(normal), tangent: Float32Array.from(tangent), uv: Float32Array.from(uv), index: Uint32Array.from(index), middle: [0, 0, 0], radius };
}

/** Each side of the cube: where it looks, and where its picture goes to the right. */
const SIDES = [[[0, 0, 1], [1, 0, 0]], [[0, 0, -1], [-1, 0, 0]], [[1, 0, 0], [0, 0, -1]], [[-1, 0, 0], [0, 0, 1]], [[0, 1, 0], [1, 0, 0]], [[0, -1, 0], [1, 0, 0]]];
export const cross = (a: number[], b: number[]): number[] => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

export function ownMesh(thing: OwnThing): Mesh {
	if (thing === 'ball') return { ...sheets([{ across: 128, down: 64, corner: (u, v) => {
		const around = u * 2 * Math.PI, wide = Math.sin(v * Math.PI), out = [Math.sin(around) * wide, Math.cos(v * Math.PI), Math.cos(around) * wide];
		return { at: out.map((one) => one / 2), out, along: [Math.cos(around), 0, -Math.sin(around)] };
	} }], 0.5), wraps: true };
	if (thing === 'plane') return sheets([{ across: 96, down: 96, corner: (u, v) => ({ at: [u * 2 - 1, 0, v * 2 - 1], out: [0, 1, 0], along: [1, 0, 0] }) }], 1.15);
	return sheets(SIDES.map(([out, along]) => ({ across: 24, down: 24, corner: (u: number, v: number) => {
		const up = cross(out, along);
		return { at: out.map((one, n) => one / 2 + along[n] * (u - 0.5) + up[n] * (0.5 - v)), out, along };
	} })), 0.87);
}
