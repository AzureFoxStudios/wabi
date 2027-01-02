/** A model of somebody's, as one thing for a shader: its shape only. Its own colours stay behind. */
import { fetchUpload } from '$lib/fileLinks/fetchSigned';
import { loadObjLoader, loadStlLoader, loadThree, readGltf } from '$lib/threeEngine';
import type { Trouble } from './plan';
import { cross, type Mesh } from './things';

/** More than this is no fun to wait for, and too much for a small graphics card. Half a million corners hold the page for about a second. */
const MOST_BYTES = 100e6, MOST_CORNERS = 600_000;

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
	let words = '', root: any;
	try {
		if (kind === 'obj') root = new (await loadObjLoader())().parse(words = new TextDecoder().decode(bytes));
		else if (kind === 'stl') root = new THREE.Mesh(new (await loadStlLoader())().parse(bytes));
		else root = (await readGltf(bytes, src, () => {}, signal)).scene;
		// Files without directions get one for each triangle from the 3D engine.
		return oneMesh(THREE, root, kind === 'obj', kind === 'stl' || (kind === 'obj' && !words.includes('\nvn ')));
	} catch (error) {
		if (error instanceof NoModel) throw error;
		console.warn('[shader] the model could not be read', error);
		throw new NoModel('model_unreadable');
	}
}

/** Everything in it as one mesh, each part where it stands. `upward`: its pictures begin at the bottom. `facets`: the directions in it are only those of its triangles. */
export function oneMesh(THREE: any, root: any, upward: boolean, facets = false): Mesh {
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
	const colored = shapes.some(({ geometry }) => geometry.attributes.color), color = colored ? new Float32Array(corners * 4).fill(1) : undefined, uv2 = shapes.some(({ geometry }) => geometry.attributes.uv1) ? new Float32Array(corners * 2) : undefined;
	const unsure: [number, number][] = [], bare: [number, number][] = [], at = new THREE.Vector3(), turn = new THREE.Matrix3();
	let first = 0, next = 0;
	for (const { one, geometry, bare: placeless, count, drawn: all } of shapes) {
		const { normal: outs, uv: places, uv1: others, color: paint } = geometry.attributes, from = next;
		turn.getNormalMatrix(one.matrixWorld);
		for (let n = 0; n < count; n++) {
			// As it stands at the start: bones and shape keys included. A copy has the corners in another order.
			if (geometry === one.geometry) one.getVertexPosition(n, at); else at.fromBufferAttribute(geometry.attributes.position, n);
			at.applyMatrix4(one.matrixWorld).toArray(position, (first + n) * 3);
			if (outs && !one.isSkinnedMesh) at.fromBufferAttribute(outs, n).applyMatrix3(turn).normalize().toArray(normal, (first + n) * 3);
			if (places) { uv[(first + n) * 2] = places.getX(n); uv[(first + n) * 2 + 1] = upward ? 1 - places.getY(n) : places.getY(n); }
			if (others) { uv2![(first + n) * 2] = others.getX(n); uv2![(first + n) * 2 + 1] = upward ? 1 - others.getY(n) : others.getY(n); }
			if (paint) color!.set([paint.getX(n), paint.getY(n), paint.getZ(n), paint.itemSize > 3 ? paint.getW(n) : 1], (first + n) * 4);
		}
		// A triangle with a corner that is not there.
		for (let n = 0; geometry.index && n < all; n++) if (geometry.index.getX(n) >= count) throw new NoModel('model_unreadable');
		const mirrored = one.matrixWorld.determinant() < 0, corner = (n: number) => first + (geometry.index ? geometry.index.getX(n) : n);
		for (let n = 0; n + 2 < all; n += 3) { index[next++] = corner(n); index[next++] = corner(mirrored ? n + 2 : n + 1); index[next++] = corner(mirrored ? n + 1 : n + 2); }
		if (!outs || facets || one.isSkinnedMesh) unsure.push([from, next]);
		if (placeless) bare.push([from, next]);
		first += count;
	}
	if (position.some((value) => !Number.isFinite(value))) throw new NoModel('model_unreadable');
	if (unsure.length) lookOut(position, normal, unsure.length === shapes.length ? index : Uint32Array.from(unsure.flatMap(([from, to]) => [...index.subarray(from, to)])));

	const least = [Infinity, Infinity, Infinity], most = [-Infinity, -Infinity, -Infinity];
	for (const n of index) for (let axis = 0; axis < 3; axis++) { const value = position[n * 3 + axis]; least[axis] = Math.min(least[axis], value); most[axis] = Math.max(most[axis], value); }
	const middle = least.map((value, axis) => (value + most[axis]) / 2), size = Math.max(...most.map((value, axis) => value - least[axis])) || 1;
	let far = 0;
	for (const n of index) far = Math.max(far, Math.hypot(position[n * 3] - middle[0], position[n * 3 + 1] - middle[1], position[n * 3 + 2] - middle[2]));
	for (const [from, to] of bare) laidAround(position, uv, index, from, to, least, size);
	return { position, normal, tangent: along(position, normal, uv, index), uv, uv2, color, index, middle, radius: far || 1 };
}

const corner = (all: Float32Array, n: number): number[] => [all[n * 3], all[n * 3 + 1], all[n * 3 + 2]];
const less = (a: number[], b: number[]): number[] => a.map((one, n) => one - b[n]);

/** What counts as one surface: triangles that lean no further from each other than this (the cosine of 60 degrees). */
const SOFT = 0.5;
/**
 * Which way each corner looks, from the triangles that meet there. Corners in the same place belong together, even where
 * the file has one for each triangle, or a shader that moves them tears the surface open. A sharp edge stays one.
 */
function lookOut(position: Float32Array, normal: Float32Array, index: Uint32Array) {
	const count = position.length / 3, faces = index.length / 3, out = new Float32Array(faces * 3), used = new Uint8Array(count);
	for (const n of index) { used[n] = 1; normal.fill(0, n * 3, n * 3 + 3); }
	for (let face = 0; face < faces; face++) {
		const a = corner(position, index[face * 3]), looks = cross(less(corner(position, index[face * 3 + 1]), a), less(corner(position, index[face * 3 + 2]), a));
		out.set(looks, face * 3);
		for (let n = 0; n < 3; n++) for (let axis = 0; axis < 3; axis++) normal[index[face * 3 + n] * 3 + axis] += looks[axis];
	}
	// The same place gets the same number.
	const order = new Uint32Array(used.reduce((sum, one) => sum + one, 0)), place = new Uint32Array(count);
	for (let n = 0, next = 0; n < count; n++) if (used[n]) order[next++] = n;
	order.sort((a, b) => position[a * 3] - position[b * 3] || position[a * 3 + 1] - position[b * 3 + 1] || position[a * 3 + 2] - position[b * 3 + 2]);
	let places = 0;
	for (let n = 0; n < order.length; n++) {
		const here = order[n] * 3, last = n ? order[n - 1] * 3 : 0;
		if (!n || position[here] !== position[last] || position[here + 1] !== position[last + 1] || position[here + 2] !== position[last + 2]) places += 1;
		place[order[n]] = places - 1;
	}
	// The triangles of each place, one place after the other.
	const from = new Uint32Array(places + 1);
	for (const n of index) from[place[n] + 1] += 1;
	for (let n = 0; n < places; n++) from[n + 1] += from[n];
	const next = from.slice(), meet = new Uint32Array(index.length);
	for (let n = 0; n < index.length; n++) meet[next[place[index[n]]]++] = Math.floor(n / 3);
	const own = normal.slice();
	for (const n of order) {
		const looks = corner(own, n), long = Math.hypot(...looks), sum = [0, 0, 0];
		// A place where thousands meet is the tip of something, and a few of them say enough.
		const first = from[place[n]], last = Math.min(from[place[n] + 1], first + 256);
		for (let at = first; at < last; at++) {
			const other = corner(out, meet[at]);
			if (looks[0] * other[0] + looks[1] * other[1] + looks[2] * other[2] >= SOFT * long * Math.hypot(...other)) for (let axis = 0; axis < 3; axis++) sum[axis] += other[axis];
		}
		const all = Math.hypot(...sum);
		normal.set(all ? sum.map((one) => one / all) : [0, 1, 0], n * 3);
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
