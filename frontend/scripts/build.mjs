import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { brotliCompress, constants } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';
import { changePictures, lookAssets, onDemandAssets, openingPictures } from './on-demand-assets.mjs';

const forceStatic = process.argv.includes('--static');
const env = { ...process.env };

if (forceStatic) {
	env.STATIC_BUILD = '1';
}

if (!env.STATIC_BUILD) {
	console.log('');
	console.log('⚠️  STATIC_BUILD is unset. Default frontend build uses adapter-node (no index.html).');
	console.log('    For production / Docker / deploy, use: npm run build:static');
	console.log('    The static build (adapter-static) emits index.html for rust_embed.');
	console.log('');
	console.log('    Building with adapter-node anyway (for dev/SSR use). Set STATIC_BUILD=1 to silence.');
	console.log('');
}

const appRoot = fileURLToPath(new URL('../', import.meta.url));

// The emoji pictures are not in Git. Only the Docker build fetches them by itself.
if (!existsSync(join(appRoot, 'static', 'openmoji', 'png', '1F602.png'))) {
	console.warn('\n⚠️  The emoji pictures are missing, so this build shows each device\'s own emoji instead.');
	console.warn('    To include them, run this in frontend/ and build again: sh scripts/fetch-openmoji.sh\n');
}
const viteCliPath = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url));
const result = spawnSync(process.execPath, [viteCliPath, 'build'], {
	cwd: appRoot,
	env,
	stdio: 'inherit'
});

if (result.error) {
	console.error('[build] Failed to start Vite build:', result.error);
	process.exit(1);
}

if (result.status !== 0) process.exit(result.status ?? 1);

if (env.STATIC_BUILD) {
	const output = join(appRoot, 'build');
	const immutable = join(output, '_app', 'immutable');
	const files = [];
	async function collect(directory) {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) await collect(path);
			else if (entry.isFile()) files.push(`/${relative(output, path).split(sep).join('/')}`);
		}
	}
	await collect(immutable);
	files.sort();
	if (files.length === 0) throw new Error('[build] Static output has no immutable application assets');

	// The files a visit needs go into the page itself (the script in src/app.html asks for them at once).
	const pagePath = join(output, 'index.html');
	const page = await readFile(pagePath, 'utf8');
	const visitMarker = '/*__WABI_VISIT_FILES__*/null';
	const visitPath = join(output, 'wabi-first-visit.json');
	const visit = JSON.parse(await readFile(visitPath, 'utf8'));
	const named = files.filter((file) => page.includes(file)); // the page asks for these itself
	const bytes = async (list) => (await Promise.all(list.map((file) => stat(join(output, file))))).reduce((sum, { size }) => sum + size, 0);
	for (const part of ['door', 'join', 'opening']) visit[part] = visit[part].filter((file) => !named.includes(file));
	// For the lines that show how much is still missing.
	visit.size = { door: await bytes(visit.door), join: await bytes([...named, ...visit.join]), opening: await bytes([...named, ...visit.opening]), app: await bytes(visit.app) };
	for (const words of Object.values(visit.languages)) { words.size = await bytes(words.app); words.doorSize = await bytes(words.door); }
	// How big each file is that may have to make room for something more urgent.
	visit.bytes = Object.fromEntries(await Promise.all([...new Set([...visit.door, ...visit.app, ...Object.values(visit.languages).flatMap((words) => [...words.door, ...words.app, ...words.later])])].map(async (file) => [file, await bytes([file])])));
	if (!page.includes(visitMarker)) throw new Error('[build] index.html has no place for the files of the first visit');
	// The script in src/app.html brings each page its stylesheets, so that the start screen shows before they are here.
	if (/rel="stylesheet"/.test(page)) throw new Error('[build] index.html names a stylesheet itself now: it would keep the start screen empty. Import it in a layout below src/routes/ instead of the outermost one.');
	for (const [name, styles] of Object.entries(visit.styles)) if (!styles.length) throw new Error(`[build] The first visit has no stylesheets for: ${name}`);
	await writeFile(pagePath, page.replace(visitMarker, () => JSON.stringify(visit)));
	await rm(visitPath);

	// What the app opens with comes first in the offline copy, so it is there when somebody signs in.
	// Every browser with a service worker reads woff2, so the older font formats stay out of the copy.
	const first = [...visit.door, ...visit.app, ...visit.languages.en.app, ...visit.languages.en.later];
	// The 3D engine, the pictures of the looks and those in What's new stay out as well: they are stored
	// when somebody uses them.
	const onDemand = new Set([...changePictures(files), ...openingPictures(files), ...onDemandAssets(JSON.parse(await readFile(join(output, 'wabi-workspace-bundle.json'), 'utf8'))), ...lookAssets(files)]);
	const offline = [...first, ...files.filter((file) => !first.includes(file) && !onDemand.has(file) && !/\.(?:woff|ttf)$/.test(file))];
	const swPath = join(output, 'sw.js');
	const sw = await readFile(swPath, 'utf8');
	const shell = await readFile(join(output, 'index.html'));
	const idMarker = "const BUILD_ID = 'unversioned';";
	const assetsMarker = 'const APP_PRECACHE_URLS = [];';
	if (!sw.includes(idMarker) || !sw.includes(assetsMarker)) {
		throw new Error('[build] Service worker precache markers are missing');
	}
	const buildId = createHash('sha256').update(shell).update(JSON.stringify(files)).update(sw).digest('hex').slice(0, 16);
	// The page says which version it is, so that a worker never keeps the page of another one.
	const built = shell.toString('utf8');
	const breaks = /<meta name="wabi-breaks-older" content="(\d+)" ?\/?>/.exec(built);
	const breaksMarker = 'const BREAKS_OLDER = 0;';
	if (!breaks || !sw.includes(breaksMarker)) throw new Error('[build] The page or the service worker no longer says which older versions it breaks');
	await writeFile(pagePath, built.replace(breaks[0], () => `${breaks[0]}\n\t\t<meta name="wabi-version" content="${buildId}" />`));
	await writeFile(swPath, sw.replace(idMarker, `const BUILD_ID = '${buildId}';`).replace(breaksMarker, `const BREAKS_OLDER = ${breaks[1]};`).replace(assetsMarker, `const APP_PRECACHE_URLS = ${JSON.stringify(offline)};`));
	await writeFile(join(output, 'precache-manifest.json'), JSON.stringify({ buildId, assets: offline, onDemand: files.filter((file) => onDemand.has(file)) }));
	console.log(`[build] Prepared ${offline.length} immutable assets for offline use, ${onDemand.size} more on demand (${buildId})`);

	// Compressed once here as small as possible, instead of quickly for every request: a sixth less to
	// load. The server sends NAME.br to every browser that takes it and never lists it by that name.
	const compress = promisify(brotliCompress);
	const texts = files.filter((file) => /\.(?:js|mjs|css|wasm|json|svg)$/.test(file));
	let before = 0, after = 0;
	await Promise.all(Array.from({ length: 4 }, async () => {
		for (let file; (file = texts.pop()); ) {
			const plain = await readFile(join(output, file));
			if (plain.length < 256) continue;
			const small = await compress(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: plain.length } });
			if (small.length >= plain.length) continue;
			await writeFile(join(output, `${file}.br`), small);
			before += plain.length; after += small.length;
		}
	}));
	console.log(`[build] Compressed ${(before / 1e6).toFixed(1)} MB to ${(after / 1e6).toFixed(1)} MB`);
}
