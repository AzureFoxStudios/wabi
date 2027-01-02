import { describe, expect, test } from 'bun:test';
import * as THREE from 'three';
import { NoModel, oneMesh } from './modelThing';
import { cross, OWN_THINGS, ownMesh, type Mesh } from './things';

const three = (all: ArrayLike<number>, n: number) => [all[n * 3], all[n * 3 + 1], all[n * 3 + 2]];
const dot = (a: number[], b: number[]) => a.reduce((sum, one, n) => sum + one * b[n], 0);
/** Every triangle is seen from where its corners look, and the picture goes on to the right along the tangent. */
function facesOut(mesh: Mesh) {
	for (let n = 0; n < mesh.index.length; n += 3) {
		const [a, b, c] = [...mesh.index.subarray(n, n + 3)].map((at) => three(mesh.position, at));
		const out = cross(b.map((one, axis) => one - a[axis]), c.map((one, axis) => one - a[axis]));
		if (Math.hypot(...out) < 1e-9) continue;
		if (dot(out, three(mesh.normal, mesh.index[n])) <= 0) return false;
	}
	return true;
}

describe('the things of our own', () => {
	for (const thing of OWN_THINGS) test(thing, () => {
		const mesh = ownMesh(thing), count = mesh.position.length / 3;
		expect([mesh.normal.length / 3, mesh.tangent.length / 4, mesh.uv.length / 2]).toEqual([count, count, count]);
		expect(Math.max(...mesh.index)).toBe(count - 1);
		expect(facesOut(mesh)).toBe(true);
		for (let n = 0; n < count; n += 97) {
			const out = three(mesh.normal, n), along = [...mesh.tangent.subarray(n * 4, n * 4 + 3)];
			expect(Math.hypot(...out)).toBeCloseTo(1, 4);
			expect(dot(out, along)).toBeCloseTo(0, 4);
		}
	});
});

describe('a model as one thing', () => {
	const box = () => new THREE.BoxGeometry(2, 2, 2);
	test('each part where it stands, mirrored ones too', () => {
		const root = new THREE.Group(), left = new THREE.Mesh(box()), right = new THREE.Mesh(box());
		left.position.x = -5;
		right.position.x = 5;
		right.scale.x = -1;
		root.add(left, right);
		const mesh = oneMesh(THREE, root, false);
		expect(mesh.middle).toEqual([0, 0, 0]);
		expect(mesh.radius).toBeCloseTo(Math.hypot(6, 1, 1), 4);
		expect(mesh.index.length).toBe(72);
		expect(facesOut(mesh)).toBe(true);
	});
	test('a shape alone gets its looks and a place on the picture', () => {
		const geometry = box();
		geometry.deleteAttribute('normal');
		geometry.deleteAttribute('uv');
		const mesh = oneMesh(THREE, new THREE.Mesh(geometry), false);
		expect(facesOut(mesh)).toBe(true);
		expect(Math.min(...mesh.uv)).toBe(0);
		expect(Math.max(...mesh.uv)).toBe(1);
		// Every side shows the picture the right way round: to the right along the tangent, and up against `v`.
		for (let n = 0; n < mesh.position.length / 3; n++) expect(mesh.tangent[n * 4 + 3]).toBe(1);
	});
	test('triangles that bring no directions make one surface, and an edge stays one', () => {
		const ball = oneMesh(THREE, new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16).toNonIndexed()), true, true);
		// Everybody in one place looks the same way: out of the middle.
		for (let n = 0; n < ball.position.length / 3; n++) expect(dot(three(ball.normal, n), three(ball.position, n))).toBeGreaterThan(0.98);
		const cube = oneMesh(THREE, new THREE.Mesh(box().toNonIndexed()), true, true);
		for (let n = 0; n < cube.position.length / 3; n++) expect(Math.max(...three(cube.normal, n).map(Math.abs))).toBeCloseTo(1, 5);
	});
	test('pictures of an OBJ begin at the bottom', () => {
		const [down, up] = [false, true].map((upward) => oneMesh(THREE, new THREE.Mesh(box()), upward).uv);
		expect(up[1]).toBeCloseTo(1 - down[1], 5);
	});
	test('bones stand as they do at the start', () => {
		const geometry = box(), count = geometry.attributes.position.count, bone = new THREE.Bone();
		geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
		geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(Array.from({ length: count * 4 }, (_, n) => (n % 4 ? 0 : 1)), 4));
		const body = new THREE.SkinnedMesh(geometry, new THREE.MeshBasicMaterial());
		body.add(bone);
		body.bind(new THREE.Skeleton([bone]));
		bone.position.y = 3;
		expect(oneMesh(THREE, body, false).middle[1]).toBeCloseTo(3, 4);
	});
	test('a second place on a picture comes along', () => {
		const geometry = box();
		geometry.setAttribute('uv1', new THREE.Float32BufferAttribute(new Float32Array(geometry.attributes.uv.count * 2).fill(0.25), 2));
		expect([...oneMesh(THREE, new THREE.Mesh(geometry), false).uv2!.subarray(0, 2)]).toEqual([0.25, 0.25]);
		expect(oneMesh(THREE, new THREE.Mesh(box()), false).uv2).toBeUndefined();
	});
	test('a triangle with a corner that is not there', () => {
		const wrong = box();
		wrong.index!.setX(4, 999);
		for (const bare of [false, true]) {
			if (bare) wrong.deleteAttribute('uv');
			expect(() => oneMesh(THREE, new THREE.Mesh(wrong), false)).toThrow(NoModel);
		}
	});
	test('nothing in it, or numbers that are none', () => {
		const wrong = box();
		wrong.attributes.position.setX(0, NaN);
		for (const root of [new THREE.Group(), new THREE.Mesh(wrong)]) expect(() => oneMesh(THREE, root, false)).toThrow(NoModel);
	});
});
