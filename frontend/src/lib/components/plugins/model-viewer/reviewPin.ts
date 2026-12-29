import { effectivelyVisible, finitePoint } from '../modelInspector';

type Triple = [number, number, number];
type Anchor = { node: number; mesh: number; primitive: number };
export type ReviewPin = Anchor & {
  format: 'wabi.glb-pin.v1';
  sha256: string;
  local: Triple;
  camera: { position: Triple; target: Triple; fovDegrees: number };
};

// Use the loader's source indices. Display names, URLs and traversal order are not identities.
export function meshAnchor(parser: any, object: any): Anchor | null {
  if (!object.isMesh || object.isSkinnedMesh || object.isInstancedMesh || object.morphTargetInfluences?.length) return null;
  const ref = parser.associations.get(object);
  if (!ref) return null;
  const node = ref.nodes ?? parser.associations.get(object.parent)?.nodes;
  const mesh = ref.meshes, primitive = ref.primitives;
  if (![node, mesh, primitive].every(i => Number.isSafeInteger(i) && i >= 0)) return null;
  if (parser.json.nodes?.[node]?.mesh !== mesh || !parser.json.meshes?.[mesh]?.primitives?.[primitive]) return null;
  return { node, mesh, primitive };
}

export async function reviewSource(gltf: any, bytes: ArrayBuffer) {
  const { parser, animations, scene } = gltf;
  if (!crypto.subtle || animations.length || bytes.byteLength > 64 * 1024 * 1024 ||
      bytes.byteLength < 12 || new DataView(bytes).getUint32(0, true) !== 0x46546c67 ||
      [...(parser.json.buffers ?? []), ...(parser.json.images ?? [])].some(x => x.uri)) return null;
  const anchors = new Map<any, Anchor>();
  scene.traverse((object: any) => {
    const anchor = meshAnchor(parser, object);
    if (anchor) anchors.set(object, anchor);
  });
  if (!anchors.size) return null;
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  return { anchors, sha256 };
}

export function placePin(source: Awaited<ReturnType<typeof reviewSource>>, hit: any, camera: any, controls: any): ReviewPin | null {
  const anchor = source?.anchors.get(hit.object);
  if (!source || !anchor || !hit.object.matrixWorld.determinant()) return null;
  const local = hit.object.worldToLocal(hit.point.clone());
  if (![local, camera.position, controls.target].every(finitePoint)) return null;
  return { format: 'wabi.glb-pin.v1', sha256: source.sha256, ...anchor, local: local.toArray(),
    camera: { position: camera.position.toArray(), target: controls.target.toArray(), fovDegrees: camera.fov } };
}

// Keep helpers outside the model so bounds, picking, measurements and exports exclude them.
export function pinMarker(THREE: any, scene: any, object: any, pin: ReviewPin) {
  const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3()]);
  // Screen-sized reticle with a clear centre for the exact point on the mesh.
  const pixels = new Uint8Array(20 * 20 * 4);
  for (let y = 0; y < 20; y++) for (let x = 0; x < 20; x++) {
    const r = Math.hypot(x - 9.5, y - 9.5);
    if (r >= 3 && r < 10) pixels.set(r >= 8 || r < 4 ? [25, 25, 25, 255] : [255, 193, 56, 255], (20 * y + x) * 4);
  }
  const map = new THREE.DataTexture(pixels, 20, 20);
  map.colorSpace = THREE.SRGBColorSpace;
  map.needsUpdate = true;
  const material = new THREE.PointsMaterial({ map, alphaTest: 0.5, size: 20, sizeAttenuation: false,
    depthWrite: false, depthTest: false, toneMapped: false });
  const marker = new THREE.Points(geometry, material);
  marker.renderOrder = 1000;
  scene.add(marker);
  return {
    update() {
      marker.visible = effectivelyVisible(object);
      marker.position.fromArray(pin.local).applyMatrix4(object.matrixWorld);
    },
    dispose() { scene.remove(marker); geometry.dispose(); material.dispose(); map.dispose(); }
  };
}
