// Files a browser asks for only when somebody opens a model: the 3D engine (three.js) and the
// STEP/IGES reader (OpenCascade), together about 15 MB. The service worker would otherwise put
// every file of the build into its offline store at the first visit. They are stored when they are
// used (`immutableAssetHandler` in static/sw.js), so a model opens offline once one was opened online.
const PACKAGES = /\/node_modules\/(?:three|@sunbox\/occt-import-js)\//;

/** `evidence` is build/wabi-workspace-bundle.json, which vite.config.ts writes. Returns served paths. */
export function onDemandAssets(evidence) {
	const heavy = new Set(evidence.chunks.filter(chunk => chunk.modules.some(id => PACKAGES.test(id.replaceAll('\\', '/')))).map(chunk => chunk.file));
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
	return new Set([...heavy].map(file => `/${file}`));
}
