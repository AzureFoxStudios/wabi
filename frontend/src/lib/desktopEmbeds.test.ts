import { expect, test } from 'bun:test';
import { Glob } from 'bun';

const SRC = new URL('../', import.meta.url).pathname;
const read = (path: string) => Bun.file(new URL(path, import.meta.url).pathname).text();

test('the content rules of the desktop app are still those `embedsBlocked` tells about', async () => {
	const csp = JSON.parse(await read('../../../src-tauri/tauri.conf.json')).app.security.csp as string;
	const rules = new Map(csp.split(';').map((rule) => { const [name, ...values] = rule.trim().split(/\s+/); return [name, values] as const; }));
	// A frame falls back to `default-src`. Once an address is let in, its place must stop asking `embedsBlocked`.
	expect(rules.get('frame-src') ?? rules.get('child-src') ?? rules.get('default-src')).toEqual(["'self'"]);
	expect(rules.get('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
});

test('every place with a frame of another site asks first', async () => {
	const places: string[] = [];
	for await (const path of new Glob('**/*.svelte').scan(SRC)) {
		const text = await Bun.file(SRC + path).text();
		const frames = text.match(/<iframe\b|www\.youtube\.com\/iframe_api/g)?.length ?? 0;
		// The question itself, not only its import.
		if (frames > (text.match(/\bembedsBlocked\(\)/g)?.length ?? 0)) places.push(path);
	}
	expect(places.sort()).toEqual([
		// Shows a file it fetched itself, from this app's own address. No screen opens it now.
		'lib/components/LoreChannel.svelte',
		// No screen opens it: the map in use draws itself.
		'lib/components/map/MapViewportDetails.svelte'
	]);
});

test('what needs a program of another site is behind the note', async () => {
	const users: string[] = [];
	for await (const path of new Glob('**/*.{ts,svelte}').scan(SRC)) {
		if (!/\.test\.ts$/.test(path) && /https:\/\/(esm\.sh|cdn\.jsdelivr\.net)/.test(await Bun.file(SRC + path).text())) users.push(path);
	}
	// `ModelViewer3D` and its worker are reached through the two CAD viewers here, and by the web version.
	expect(users.sort()).toEqual([
		'lib/cad/occtCad.worker.ts',
		'lib/components/plugins/ModelViewer3D.svelte',
		'lib/components/plugins/OcctCadViewer.svelte',
		'lib/components/plugins/ThreeMFViewer.svelte',
		'lib/components/plugins/model-loader.worker.ts'
	]);
	const launcher = await read('./components/ModelViewerLauncher.svelte');
	const note = launcher.indexOf("previewKind === 'cad-3d' && embedsBlocked()");
	expect(note).toBeGreaterThan(0);
	for (const viewer of ['<ThreeMFViewer', '<OcctCadViewer']) expect(launcher.indexOf(viewer)).toBeGreaterThan(note);
});
