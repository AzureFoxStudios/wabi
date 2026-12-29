import { expect, test } from 'bun:test';
import * as THREE from 'three';
import { meshAnchor, pinMarker, placePin, reviewSource } from './reviewPin';

function fixture() {
  const scene = new THREE.Scene();
  const group = new THREE.Group();
  const object = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  scene.add(group);
  group.add(object);
  group.position.set(3, 4, -1);
  group.rotation.y = 1;
  group.scale.set(3, 1, 2);
  scene.updateMatrixWorld(true);
  const json = { nodes: [{ mesh: 0 }], meshes: [{ primitives: [{}, {}] }], buffers: [{}] };
  const associations = new Map<any, any>([[group, { nodes: 0 }], [object, { meshes: 0, primitives: 1 }]]);
  const gltf = { parser: { json, associations }, scene, animations: [] };
  const bytes = new Uint8Array([103, 108, 84, 70, 2, 0, 0, 0, 12, 0, 0, 0]);
  return { gltf, object, group, scene, bytes };
}

test('a pin follows the original surface under rotation and nonuniform scale', async () => {
  const { gltf, object, group, scene, bytes } = fixture();
  const source = await reviewSource(gltf, bytes.buffer);
  const point = new THREE.Vector3(0.5, 0.3, -0.2);
  const hit = { object, point: object.localToWorld(point.clone()) };
  const camera = new THREE.PerspectiveCamera(48);
  const pin = placePin(source, hit, camera, { target: new THREE.Vector3() })!;
  expect(pin).toMatchObject({ node: 0, mesh: 0, primitive: 1, camera: { fovDegrees: 48 } });
  expect(new THREE.Vector3(...pin.local).distanceTo(point)).toBeLessThan(1e-6);
  const marker = pinMarker(THREE, scene, object, pin);
  camera.position.x = 21;
  group.position.addScalar(8);
  group.rotation.z = 0.3;
  scene.updateMatrixWorld(true);
  marker.update();
  expect(scene.children[1].position.distanceTo(object.localToWorld(point))).toBeLessThan(1e-6);
  expect(pin.camera.position[0]).toBe(0);
  group.visible = false;
  marker.update();
  expect(scene.children[1].visible).toBe(false);
  marker.dispose();
  expect(scene.children).toHaveLength(1);
});

test('revision changes with bytes, and external or animated assets are excluded', async () => {
  const { gltf, bytes } = fixture();
  const first = await reviewSource(gltf, bytes.buffer);
  bytes[8]++;
  expect((await reviewSource(gltf, bytes.buffer))?.sha256).not.toBe(first?.sha256);
  expect(await reviewSource({ ...gltf, animations: [{}] }, bytes.buffer)).toBeNull();
  gltf.parser.json.buffers.push({ uri: 'part.bin' });
  expect(await reviewSource(gltf, bytes.buffer)).toBeNull();
});

test('ambiguous or unsupported hits never fall back to names', () => {
  const { gltf, object, group } = fixture();
  expect(meshAnchor(gltf.parser, Object.assign(object, { isSkinnedMesh: true }))).toBeNull();
  Object.assign(object, { isSkinnedMesh: false });
  gltf.parser.associations.delete(group);
  expect(meshAnchor(gltf.parser, object)).toBeNull();
});
