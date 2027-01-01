import { readdirSync, readFileSync } from 'node:fs';

// Files a browser asks for only when somebody opens a model: the 3D engine (three.js) and the
// STEP/IGES reader (OpenCascade), together about 15 MB. The service worker would otherwise put
// every file of the build into its offline store at the first visit. They are stored when they are
// used (`immutableAssetHandler` in static/sw.js), so a model then opens offline, until Wabi was updated
// twice without one being opened.
// It stops the build when it finds no engine, or a file that holds something else as well: either way
// the list would be wrong without anybody noticing.
const PACKAGES = /\/node_modules\/(?:three|@sunbox\/occt-import-js)\//;

/** `evidence` is build/wabi-workspace-bundle.json, which vite.config.ts writes. Returns served paths. */
export function onDemandAssets(evidence) {
	const heavy = new Set(evidence.chunks.filter(chunk => chunk.modules.some(id => PACKAGES.test(id.replaceAll('\\', '/')))).map(chunk => chunk.file));
	const ownWorkers = /\/src\/lib\/(?:cad\/|components\/plugins\/model-loader\.worker\.ts)/;
	for (const chunk of evidence.chunks) if (heavy.has(chunk.file)) {
		const other = chunk.modules.find(id => !PACKAGES.test(id.replaceAll('\\', '/')) && !(chunk.kind === 'worker' && ownWorkers.test(id.replaceAll('\\', '/'))));
		if (other) throw new Error(`[build] ${chunk.file} holds the 3D engine together with ${other}, which would then be missing offline`);
	}
	const bundles = new Map(evidence.chunks.map(chunk => [chunk.file, chunk]));
	// A page that needed one of them to start would then not start offline.
	const seen = new Set();
	const queue = evidence.chunks.filter(chunk => chunk.kind === 'bundle' && chunk.entry).map(chunk => chunk.file);
	while (queue.length) {
		const file = queue.pop();
		if (seen.has(file)) continue;
		seen.add(file);
		if (heavy.has(file)) throw new Error(`[build] ${file} holds the 3D engine and is loaded before a model is opened`);
		queue.push(...(bundles.get(file)?.imports ?? []));
	}
	for (const asset of evidence.assets) if (/\/occt-import-js[.-][^/]*\.wasm$/.test(asset.file)) heavy.add(asset.file);
	if (![...bundles.values()].some(chunk => chunk.modules.some(id => /[\\/]node_modules[\\/]three[\\/]build[\\/]/.test(id))) || ![...heavy].some(file => file.endsWith('.wasm')))
		throw new Error('[build] The 3D engine or the STEP/IGES reader is not where on-demand-assets.mjs looks for it');
	return new Set([...heavy].map(file => `/${file}`));
}

/**
 * Pictures and title faces of the looks (src/lib/theme/looks.ts), about 2.4 MB: only somebody who wears a
 * look, or opens the theme picker, needs them. Their stylesheets are small and stay in the offline store.
 * `files` are the served paths of the build. Stops the build when a source file has no built file.
 */
export function lookAssets(files) {
	const looks = new URL('../src/styles/looks/', import.meta.url);
	const pictures = readdirSync(new URL('art/', looks)).filter((name) => name.endsWith('.webp'));
	const faces = [...readFileSync(new URL('faces.css', looks), 'utf8').matchAll(/url\('[^']*\/([^'/]+\.woff2)'\)/g)].map((match) => match[1]);
	return new Set([...pictures, ...faces].map((name) => {
		const built = files.find((file) => builtFrom(file, name));
		if (!built) throw new Error(`[build] ${name} of a look is not in the build where on-demand-assets.mjs looks for it`);
		return built;
	}));
}

/** `cover.webp` is built as `/_app/immutable/assets/cover.<hash>.webp`. */
function builtFrom(file, name) {
	const [, stem, type] = /^(.+)\.(\w+)$/.exec(name), base = file.slice(file.lastIndexOf('/') + 1);
	return base.startsWith(`${stem}.`) && base.endsWith(`.${type}`) && !base.slice(stem.length + 1, -type.length - 1).includes('.');
}

/**
 * The pictures of the change notes (changes/, shown in What's new): each update brings more, and few
 * people look at them twice. A very small one is part of a script and has no file.
 */
export function changePictures(files) {
	const notes = new URL('../../changes/', import.meta.url);
	const names = readdirSync(notes, { withFileTypes: true }).filter((entry) => entry.isDirectory())
		.flatMap((entry) => readdirSync(new URL(`${entry.name}/`, notes)).filter((name) => /\.(?:webp|png|jpg)$/.test(name)));
	return files.filter((file) => names.some((name) => builtFrom(file, name)));
}

/** The pictures in the story on the opening page (src/lib/opening): whoever has the app has read it. */
export function openingPictures(files) {
	const names = readdirSync(new URL('../src/lib/opening/pictures/', import.meta.url));
	return files.filter((file) => names.some((name) => builtFrom(file, name)));
}
