// Makes static/sample-model.glb, the model behind "Try a sample": a small flanged bearing made here,
// so that trying the viewer calls no other site. Run it again only to change the model.
import { writeFile } from 'node:fs/promises';
import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';

// The exporter reads its Blob through this browser class.
globalThis.FileReader ??= class { readAsArrayBuffer(blob) { void blob.arrayBuffer().then((result) => { this.result = result; this.onloadend(); }); } };

const plate = new THREE.Shape();
plate.absarc(0, 0, 40, 0, Math.PI * 2, false);
const hole = (x, y, r) => { const path = new THREE.Path(); path.absarc(x, y, r, 0, Math.PI * 2, true); plate.holes.push(path); };
hole(0, 0, 14);
for (let i = 0; i < 6; i += 1) hole(Math.cos(i * Math.PI / 3) * 31, Math.sin(i * Math.PI / 3) * 31, 3.5);
const ring = new THREE.Shape();
ring.absarc(0, 0, 21, 0, Math.PI * 2, false);
const bore = new THREE.Path(); bore.absarc(0, 0, 14, 0, Math.PI * 2, true); ring.holes.push(bore);
const options = { curveSegments: 20, bevelEnabled: false };
const steel = new THREE.MeshStandardMaterial({ name: 'Steel', color: 0x9aa7b0, metalness: 0.35, roughness: 0.5 });
const brass = new THREE.MeshStandardMaterial({ name: 'Brass', color: 0xc9a14a, metalness: 0.35, roughness: 0.45 });
const part = (name, shape, depth, z, material) => {
	const solid = new THREE.ExtrudeGeometry(shape, { ...options, depth });
	solid.deleteAttribute('uv'); solid.clearGroups();
	const mesh = new THREE.Mesh(mergeVertices(solid), material);
	mesh.name = name; mesh.position.z = z; return mesh;
};
const root = new THREE.Group();
root.name = 'Flanged bearing'; root.rotation.x = -Math.PI / 2; root.scale.setScalar(0.001);
root.add(part('Flange', plate, 6, 0, steel), part('Bush', ring, 22, 7.6, brass));
root.updateMatrixWorld(true);
const glb = await new GLTFExporter().parseAsync(root, { binary: true });
await writeFile(new URL('../static/sample-model.glb', import.meta.url), new Uint8Array(glb));
console.log(`static/sample-model.glb: ${glb.byteLength} bytes`);
