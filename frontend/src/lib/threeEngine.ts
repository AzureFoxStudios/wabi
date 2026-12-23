/**
 * The 3D engine (three.js), from this build of Wabi. Each part is a file of its own that
 * a browser asks for when a model is opened, not before. `scripts/on-demand-assets.mjs`
 * keeps those files out of the offline store of the first visit, and
 * `foreignCode.test.ts` fails when program code is loaded from another host again.
 */
import { fetchUpload } from './fileLinks/fetchSigned';
import { bytesAt } from './fileLinks/localFiles';

export const loadThree = (): Promise<any> => import('three');
export const loadOrbitControls = async (): Promise<any> => (await import('three/examples/jsm/controls/OrbitControls.js')).OrbitControls;
export const loadObjLoader = async (): Promise<any> => (await import('three/examples/jsm/loaders/OBJLoader.js')).OBJLoader;
export const loadStlLoader = async (): Promise<any> => (await import('three/examples/jsm/loaders/STLLoader.js')).STLLoader;
export const load3mfLoader = async (): Promise<any> => (await import('three/examples/jsm/loaders/3MFLoader.js')).ThreeMFLoader;
export const loadGltfExporter = async (): Promise<any> => (await import('three/examples/jsm/exporters/GLTFExporter.js')).GLTFExporter;

/** The bytes of a model: a file of the community, one from this device or one Wabi converted. */
export async function readModel(address: string, signal?: AbortSignal): Promise<ArrayBuffer> {
	const response = await fetchUpload(address, { signal });
	if (!response.ok) throw new Error(`Could not load this model (${response.status}).`);
	return await response.arrayBuffer();
}

/**
 * A glTF file can name its pictures and shapes by address. They may be inside the file
 * or where the model itself is: a file somebody sent must not make everyone who opens it
 * call another site. A model from this device has no such place.
 */
export function isOwnModelPart(part: string, model: string, page: string): boolean {
	try {
		const url = new URL(part, page), home = new URL(model, page);
		if (/^(?:data|blob):$/.test(url.protocol)) return true;
		return /^https?:$/.test(home.protocol) && url.origin === home.origin;
	} catch {
		return false;
	}
}

/** `onRefused` hears about every part that was not loaded. */
export async function readGltf(bytes: ArrayBuffer, address: string, onRefused: () => void, signal?: AbortSignal): Promise<any> {
	const [THREE, { GLTFLoader }] = await Promise.all([loadThree(), import('three/examples/jsm/loaders/GLTFLoader.js') as Promise<any>]);
	const manager = new THREE.LoadingManager();
	manager.setURLModifier((part: string) => {
		if (isOwnModelPart(part, address, location.href)) return part;
		onRefused();
		throw new Error('A part of this model is in another place.');
	});
	const loader = new GLTFLoader(manager);
	// The engine reads what is inside the file with `fetch` of a blob: or data: address, which the
	// desktop app and front doors refuse. An img may show such a picture; shapes are decoded here.
	loader.register((parser: any) => {
		parser.textureLoader = new THREE.TextureLoader(manager);
		parser.fileLoader = {
			load(part: string, onLoad: (bytes: ArrayBuffer) => void, _progress: unknown, onError: (reason: unknown) => void) {
				const inside = bytesAt(manager.resolveURL(part));
				(inside ? inside.arrayBuffer() : readModel(part, signal)).then(onLoad).catch(onError);
			}
		};
		return { name: 'WABI_parts_without_fetch' };
	});
	const base = /^(?:blob|data):/i.test(address) ? '' : THREE.LoaderUtils.extractUrlBase(address.split(/[?#]/, 1)[0]);
	return await loader.parseAsync(bytes, base);
}
