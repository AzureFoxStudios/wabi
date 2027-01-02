/** A model of somebody's, as one thing for a shader: its shape only. Its own colours stay behind. */
import { fetchUpload } from '$lib/fileLinks/fetchSigned';
import { loadObjLoader, loadStlLoader, loadThree, readGltf } from '$lib/threeEngine';
import type { Trouble } from './plan';
import { cross, type Mesh } from './things';

/** More than this is no fun to wait for, and too much for a small graphics card. */
const MOST_BYTES = 100e6, MOST_CORNERS = 1_500_000;

export class NoModel extends Error {
	constructor(readonly why: Trouble['why']) { super(why); }
}

export async function modelMesh(src: string, name: string, signal: AbortSignal): Promise<Mesh> {
	const response = await fetchUpload(src, { signal });
	if (!response.ok) throw new NoModel('not_loaded');
	if (Number(response.headers.get('content-length')) > MOST_BYTES) { void response.body?.cancel(); throw new NoModel('model_big'); }
	const bytes = await response.arrayBuffer(), kind = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
	if (bytes.byteLength > MOST_BYTES) throw new NoModel('model_big');
	const THREE = await loadThree();
	let root: any;
	try {
		if (kind === 'obj') root = new (await loadObjLoader())().parse(new TextDecoder().decode(bytes));
		else if (kind === 'stl') root = new THREE.Mesh(new (await loadStlLoader())().parse(bytes));
		else root = (await readGltf(bytes, src, () => {}, signal)).scene;
	} catch (error) {
		console.warn('[shader] the model could not be read', error);
		throw new NoModel('model_unreadable');
	}
	return oneMesh(THREE, root, kind === 'obj');
}

/** Everything in it as one mesh, each part where it stands. `upward`: its pictures begin at the bottom. */
export function oneMesh(THREE: any, root: any, upward: boolean): Mesh {
	const parts: any[] = [];
	root.updateMatrixWorld(true);
	root.traverse((one: any) => { if (one.isMesh && one.visible && one.geometry?.attributes.position?.count) parts.push(one); });
	const shapes = parts.map((one) => {
		// Without places on a picture each triangle gets its own, so its corners are not shared.
		const bare = !one.geometry.attributes.uv, geometry = bare && one.geometry.index ? one.geometry.toNonIndexed() : one.geometry;
		return { one, geometry, bare, count: geometry.attributes.position.count, drawn: geometry.index?.count ?? geometry.attributes.position.count };
	});
	const corners = shapes.reduce((sum, { count }) => sum + count, 0), drawn = shapes.reduce((sum, one) => sum + Math.floor(one.drawn / 3) * 3, 0);
	if (!drawn) throw new NoModel('model_unreadable');
	if (corners > MOST_CORNERS || drawn > MOST_CORNERS * 3) throw new NoModel('model_big');

	const position = new Float32Array(corners * 3), normal = new Float32Array(corners * 3), uv = new Float32Array(corners * 2), index = new Uint32Array(drawn);
	const colored = shapes.some(({ geometry }) => geometry.attributes.color), color = colored ? new Float32Array(corners * 4).fill(1) : undefined;
	const unsure: [number, number][] = [], bare: [number, number][] = [], at = new THREE.Vector3(), turn = new THREE.Matrix3();
	let first = 0, next = 0;
	for (const { one, geometry, bare: placeless, count, drawn: all } of shapes) {
		const { normal: outs, uv: places, color: paint } = geometry.attributes, from = next;
		turn.getNormalMatrix(one.matrixWorld);
		for (let n = 0; n < count; n++) {
			// As it stands at the start: bones and shape keys included. A copy has the corners in another order.
			if (geometry === one.geometry) one.getVertexPosition(n, at); else at.fromBufferAttribute(geometry.attributes.position, n);
			at.applyMatrix4(one.matrixWorld).toArray(position, (first + n) * 3);
			if (outs && !one.isSkinnedMesh) at.fromBufferAttribute(outs, n).applyMatrix3(turn).normalize().toArray(normal, (first + n) * 3);
			if (places) { uv[(first + n) * 2] = places.getX(n); uv[(first + n) * 2 + 1] = upward ? 1 - places.getY(n) : places.getY(n); }
			if (paint) color!.set([paint.getX(n), paint.getY(n), paint.getZ(n), paint.itemSize > 3 ? paint.getW(n) : 1], (first + n) * 4);
		}
		const mirrored = one.matrixWorld.determinant() < 0, corner = (n: number) => first + (geometry.index ? geometry.index.getX(n) : n);
		for (let n = 0; n + 2 < all; n += 3) { index[next++] = corner(n); index[next++] = corner(mirrored ? n + 2 : n + 1); index[next++] = corner(mirrored ? n + 1 : n + 2); }
		if (!outs || one.isSkinnedMesh) unsure.push([from, next]);
		if (placeless) bare.push([from, next]);
		first += count;
	}
	if (position.some((value) => !Number.isFinite(value))) throw new NoModel('model_unreadable');
	for (const [from, to] of unsure) lookOut(position, normal, index, from, to);

	const least = [Infinity, Infinity, Infinity], most = [-Infinity, -Infinity, -Infinity];
	for (const n of index) for (let axis = 0; axis < 3; axis++) { const value = position[n * 3 + axis]; least[axis] = Math.min(least[axis], value); most[axis] = Math.max(most[axis], value); }
	const middle = least.map((value, axis) => (value + most[axis]) / 2), size = Math.max(...most.map((value, axis) => value - least[axis])) || 1;
	let far = 0;
	for (const n of index) far = Math.max(far, Math.hypot(position[n * 3] - middle[0], position[n * 3 + 1] - middle[1], position[n * 3 + 2] - middle[2]));
	for (const [from, to] of bare) laidAround(position, uv, index, from, to, least, size);
	return { position, normal, tangent: along(position, normal, uv, index), uv, color, index, middle, radius: far || 1 };
}

const corner = (all: Float32Array, n: number): number[] => [all[n * 3], all[n * 3 + 1], all[n * 3 + 2]];
const less = (a: number[], b: number[]): number[] => a.map((one, n) => one - b[n]);

/** Which way each corner looks, from the triangles around it. */
function lookOut(position: Float32Array, normal: Float32Array, index: Uint32Array, from: number, to: number) {
	for (let n = from; n < to; n += 3) for (const at of index.subarray(n, n + 3)) normal.fill(0, at * 3, at * 3 + 3);
	for (let n = from; n < to; n += 3) {
		const a = corner(position, index[n]), out = cross(less(corner(position, index[n + 1]), a), less(corner(position, index[n + 2]), a));
		for (const at of index.subarray(n, n + 3)) for (let axis = 0; axis < 3; axis++) normal[at * 3 + axis] += out[axis];
	}
	for (let n = from; n < to; n++) {
		const at = index[n] * 3, long = Math.hypot(normal[at], normal[at + 1], normal[at + 2]);
		if (long) for (let axis = 0; axis < 3; axis++) normal[at + axis] /= long; else normal[at + 1] = 1;
	}
}

/** A picture laid on from the side that each triangle looks to, once over the whole model. */
function laidAround(position: Float32Array, uv: Float32Array, index: Uint32Array, from: number, to: number, least: number[], size: number) {
	for (let n = from; n < to; n += 3) {
		const a = corner(position, index[n]), out = cross(less(corner(position, index[n + 1]), a), less(corner(position, index[n + 2]), a));
		const [x, y, z] = out.map(Math.abs), side = x > y && x > z ? 0 : y > z ? 1 : 2;
		for (const at of index.subarray(n, n + 3)) {
			const [right, up, deep] = less(corner(position, at), least).map((one) => one / size);
			uv[at * 2] = side === 0 ? (out[0] > 0 ? 1 - deep : deep) : side === 2 && out[2] < 0 ? 1 - right : right;
			uv[at * 2 + 1] = side === 1 ? (out[1] > 0 ? deep : 1 - deep) : 1 - up;
		}
	}
}

/** Where the picture goes to the right at each corner, for bumps. */
function along(position: Float32Array, normal: Float32Array, uv: Float32Array, index: Uint32Array): Float32Array {
	const count = position.length / 3, right = new Float32Array(count * 3), up = new Float32Array(count * 3), out = new Float32Array(count * 4);
	for (let n = 0; n < index.length; n += 3) {
		const [a, b, c] = index.subarray(n, n + 3), from = corner(position, a), one = less(corner(position, b), from), two = less(corner(position, c), from);
		const u1 = uv[b * 2] - uv[a * 2], v1 = uv[a * 2 + 1] - uv[b * 2 + 1], u2 = uv[c * 2] - uv[a * 2], v2 = uv[a * 2 + 1] - uv[c * 2 + 1], part = u1 * v2 - u2 * v1;
		if (!part) continue;
		for (const at of [a, b, c]) for (let axis = 0; axis < 3; axis++) {
			right[at * 3 + axis] += (one[axis] * v2 - two[axis] * v1) / part;
			up[at * 3 + axis] += (two[axis] * u1 - one[axis] * u2) / part;
		}
	}
	for (let n = 0; n < count; n++) {
		const looks = corner(normal, n), way = corner(right, n), lean = looks.reduce((sum, value, axis) => sum + value * way[axis], 0);
		let flat = way.map((value, axis) => value - looks[axis] * lean), long = Math.hypot(...flat);
		if (!(long > 1e-12)) { flat = cross(Math.abs(looks[1]) > 0.9 ? [0, 0, -1] : [0, 1, 0], looks); long = Math.hypot(...flat) || 1; }
		flat = flat.map((value) => value / long);
		const third = cross(looks, flat), same = third.reduce((sum, value, axis) => sum + value * up[n * 3 + axis], 0);
		out.set([...flat, same < 0 ? -1 : 1], n * 4);
	}
	return out;
}
