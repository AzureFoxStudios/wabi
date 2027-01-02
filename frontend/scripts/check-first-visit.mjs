#!/usr/bin/env node
// Fails when the sign-in page or an invitation starts to load much more again. Looks at a finished static build:
//
//   STATIC_BUILD=1 npm run build && node scripts/check-first-visit.mjs
//
// The limits have room for ordinary growth (about a quarter over what was measured on 23 December
// 2026). When one is passed, look first at what was added: `node scripts/check-first-visit.mjs --list`.
// docs/plans/2026-12-23-first-visit.md says what the numbers mean for somebody on a slow line.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import { DOOR_SECTIONS, FIRST_SECTIONS, lightPart, SECTIONS_OF_ONE_PAGE } from '../src/lib/i18n/door/sections.ts';
import { textKeys } from './text-keys.mjs';

const LIMITS = {
	'sign-in page': { files: 20, kB: 430 },
	'app after sign-in, on top': { files: 14, kB: 620 },
	// A person with one bar of signal waits for every one of these before they can type their name.
	'invitation': { files: 16, kB: 140 },
	// They write here while the app is still on its way (src/lib/firstRoom).
	'small room, on top': { files: 8, kB: 25 },
	'a page of its own, on top (the largest)': { files: 12, kB: 90 },
	'the set-up of a new server, on top': { files: 14, kB: 90 },
	// Its other pages come when somebody opens them (src/lib/laterPart.ts).
	'a project with its board, on top': { files: 16, kB: 66 }
};
/** Pages somebody may open first, with nothing loaded yet. The others open out of the app. */
const OWN_PAGES = /\/src\/routes\/\(app\)\/(?:opening|host|privacy|terms|connect-ai)\//;

const root = fileURLToPath(new URL('../', import.meta.url));
const text = (path) => readFileSync(root + path, 'utf8');
if (!existsSync(root + 'build/wabi-workspace-bundle.json')) throw new Error('No static build here. Run: STATIC_BUILD=1 npm run build');
// A chunk that held only styles is in the list but was not written.
const chunks = new Map(JSON.parse(text('build/wabi-workspace-bundle.json')).chunks.filter((chunk) => chunk.kind === 'bundle' && existsSync(`${root}build/${chunk.file}`)).map((chunk) => [chunk.file, chunk]));
const page = text('build/index.html');
const visit = JSON.parse(/const files = (\{.*\});/.exec(page)?.[1] ?? 'null');
const problems = [];
if (!visit) throw new Error('index.html does not name the files of the first visit (scripts/build.mjs)');

const plain = (path) => path.replace(/^\//, '');
const size = (path) => existsSync(`${root}build/${path}.br`) ? readFileSync(`${root}build/${path}.br`).length : Math.min(readFileSync(`${root}build/${path}`).length, brotliCompressSync(readFileSync(`${root}build/${path}`)).length);
/** These files and every file they cannot start without. */
function withImports(files) {
	const all = new Set(), waiting = [...files];
	for (let file; (file = waiting.pop()); ) if (!all.has(file) && existsSync(`${root}build/${file}`)) { all.add(file); waiting.push(...(chunks.get(file)?.imports ?? [])); }
	return all;
}
const named = [...page.matchAll(/<link href="\/(_app\/[^"]+)" rel="(?:modulepreload|stylesheet)"/g)].map((match) => match[1]);
const holding = (module) => [...chunks.values()].filter((chunk) => chunk.modules.some((id) => module.test(id))).map((chunk) => chunk.file);

const door = withImports([...named, ...visit.door.map(plain)]);
const app = new Set([...withImports([...visit.app, ...visit.languages.en.app].map(plain))].filter((file) => !door.has(file)));
const invitation = withImports([...named, ...visit.join.map(plain)]);
const room = new Set([...withImports(visit.room.map(plain))].filter((file) => !invitation.has(file)));
const groups = { 'sign-in page': door, 'app after sign-in, on top': app, invitation, 'small room, on top': room };
const frame = withImports(named), layout = withImports([...named, ...holding(/\/src\/routes\/\(app\)\/\+(?:layout|error)\.svelte$/)]);
const setUp = holding(/\/src\/lib\/firstSteps\/(?:(?:FirstSteps|Building|Ready)\.svelte|build\.ts)$/);
groups['the set-up of a new server, on top'] = new Set([...withImports(setUp)].filter((file) => !door.has(file)));
const project = holding(/\/src\/lib\/components\/ProjectWorkspace\.svelte$/);
groups['a project with its board, on top'] = new Set([...withImports(project)].filter((file) => !door.has(file) && !app.has(file)));
if (setUp.length < 4) problems.push('The files of a new server\'s set-up (src/lib/firstSteps) are gone or in one piece: this check no longer finds what it should measure.');
if (setUp.some((file) => door.has(file))) problems.push('The sign-in page of everybody loads the set-up of a new server.');
for (const chunk of chunks.values()) if (/\/nodes\//.test(chunk.file)) {
	const files = withImports([chunk.file]);
	if (![...files].some((file) => chunks.get(file)?.modules.some((id) => OWN_PAGES.test(id)))) continue;
	const extra = new Set([...files].filter((file) => !layout.has(file)));
	const before = groups['a page of its own, on top (the largest)'];
	const kB = (set) => [...set].reduce((sum, file) => sum + size(file), 0);
	if (!before || kB(extra) > kB(before)) groups['a page of its own, on top (the largest)'] = extra;
}

for (const [name, limit] of Object.entries(LIMITS)) {
	const files = [...groups[name]].map((file) => [file, size(file) / 1000]).sort((a, b) => b[1] - a[1]);
	const kB = files.reduce((sum, [, one]) => sum + one, 0);
	console.log(`${name}: ${files.length} files (limit ${limit.files}), ${kB.toFixed(0)} kB (limit ${limit.kB})`);
	if (process.argv.includes('--list')) for (const [file, one] of files) {
		const modules = (chunks.get(file)?.modules ?? []).filter((id) => !id.includes('?')).map((id) => id.replace(/.*\/(?:src|node_modules)\//, ''));
		console.log(`  ${one.toFixed(1).padStart(7)} kB  ${file.split('/').at(-1)}  ${modules.length} modules${modules.length ? `: ${modules.slice(0, 4).join(', ')} …` : ''}`);
	}
	if (files.length > limit.files || kB > limit.kB) problems.push(`${name}: ${files.length} files and ${kB.toFixed(0)} kB are over the limit of ${limit.files} files and ${limit.kB} kB.`);
}
if (!door.size || !app.size || !room.size || !project.length || !groups['a page of its own, on top (the largest)']?.size) problems.push('A group is empty: this check no longer finds what it should measure.');
// Whatever a page brings later has to be named with all it needs, or a lost file of it never comes again.
if (Object.keys(visit.parts ?? {}).length < 14) problems.push('index.html does not name the files of the pieces that come later (src/lib/laterPart.ts).');
for (const [piece, files] of Object.entries(visit.parts ?? {})) {
	const named = new Set(files.map((at) => plain(visit.partFiles[at])));
	for (const file of withImports([plain(piece)])) if (!named.has(file) && !app.has(file) && !door.has(file)) problems.push(`index.html does not name ${file}, which ${piece} needs.`);
}
// Signing in asks for the push client by itself, once. A browser never asks again for a file of a page
// that it lost that way, so if the app needed the same file, it would stay shut (first-visit-browser-smoke.mjs).
const push = withImports(holding(/\/src\/lib\/pwa\/pushClient\.ts$/));
if (!push.size || [...push].some((file) => app.has(file))) problems.push('src/lib/pwa/pushClient.ts is one of the app\'s own files (or gone): import it only where it is used.');
// Big parts that only a few screens need. One import in a file of the app is enough to bring them along for everybody.
for (const [what, module, instead] of [
	['what shared documents need (yjs)', /\/node_modules\/yjs\//, 'The app reads references with src/lib/workspaces/anchorLinks.ts.'],
	['what draws formulas (KaTeX)', /\/node_modules\/katex\/dist\/katex\.m?js$/, 'src/lib/formulas.ts brings it with the first formula.'],
	['the plan of a new server\'s set-up', /\/src\/lib\/firstSteps\/plan\.ts$/, 'src/lib/firstSteps/Unfinished.svelte brings it for an owner who isn\'t done.'],
	['what reads and plays shaders', /\/src\/lib\/shaders\/(?:readShader|shaderPlayer)\.ts$/, 'src/lib/shaders/play.ts comes with the press on play; the app only knows shaderFile.ts.'],
	['what reads and shows the graph of a shader', /\/src\/lib\/(?:shaders\/graph\/(?:readGraph|nodes|place)\.ts|components\/shaders\/GraphView\.svelte)$/, 'play.ts and ShaderView.svelte bring it when somebody opens a graph.'],
	['the card of a shader', /\/src\/lib\/components\/shaders\/ShaderView\.svelte$/, 'MessageFileContent.svelte and GalleryLightbox.svelte import it where they show one.'],
	['the settings of a room', /\/src\/lib\/components\/sidebar\/ChannelSettingsModal\.svelte$/, 'ChannelSidebar.svelte imports it with the first press.'],
	['the languages that color code (Prism)', /\/src\/lib\/prismGrammars\.ts$/, 'src/lib/codeColors.ts brings them with the first block of code.']
]) {
	const files = holding(module);
	if (!files.length) problems.push(`No file holds ${what}: this check no longer finds what it should measure.`);
	if (files.some((file) => app.has(file) || door.has(file))) problems.push(`The app loads ${what} at the start. ${instead}`);
}
if (holding(/\/src\/lib\/components\/LayoutRouter\.svelte$/).some((file) => door.has(file))) problems.push('The sign-in page loads the app behind it.');
const words = holding(/\/src\/lib\/hiddenWords\.ts$/);
if (!words.length || words.some((file) => door.has(file))) problems.push('The sign-in page loads what reads the words of messages (src/lib/hiddenWords.ts), or that file is gone. It asks about notifications with src/lib/notificationPermission.ts, which brings nothing else.');
if (holding(/\/src\/lib\/wabidbVideoLane\.ts$/).some((file) => door.has(file))) problems.push('The sign-in page loads what only a call needs (src/lib/wabidbVideoLane.ts). The screens take their stores from pictureStreams.ts and pictureTrouble.ts.');
const calls = holding(/\/src\/lib\/calling_impl_core\.ts$/);
if (!calls.length || calls.some((file) => door.has(file))) problems.push('The sign-in page loads what carries a call (src/lib/calling_impl_core.ts), or that file is gone. What the first page needs too, like src/lib/socket.ts, imports it where it is used.');
// An invitation and the opening page open on a phone with nothing loaded yet: they ask for all of their files at once.
for (const [name, files] of [['invitation', visit.join], ['opening page', visit.opening]]) {
	const needed = withImports(holding(name === 'invitation' ? /\/src\/routes\/join\/\+page\.svelte$/ : /\/src\/routes\/\(app\)\/opening\/\+page\.svelte$/)), asked = new Set([...frame, ...files.map(plain)]);
	for (const file of needed) if (!asked.has(file)) problems.push(`index.html does not ask for a file of the ${name} at once: ${file}`);
	if (!needed.size) problems.push(`No file holds the ${name}: this check no longer finds what it should measure.`);
}
if (!(visit.size?.join > 0 && visit.size.opening > 0 && visit.size.app > 0 && visit.languages.en.size > 0)) problems.push('index.html does not know how big the files of a first page are (scripts/build.mjs).');

// A value from a sheet of the app that an invitation uses, but no sheet of its own sets: a field without
// an edge, until the app behind it is there. Looking at the page too late does not show it.
const sheets = (files) => files.map((file) => readFileSync(`${root}build/${plain(file)}`, 'utf8')).join('\n');
const sets = (css) => new Set([...css.matchAll(/[{;](--[\w-]+):/g)].map((match) => match[1]));
const own = sheets(visit.styles.join), set = sets(own), inApp = sets(sheets(visit.styles.door));
if (!inApp.size || !set.size) problems.push('The sheets of a first page set no values: this check no longer finds what it should measure.');
for (const name of new Set([...own.matchAll(/var\((--[\w-]+)\)/g)].map((match) => match[1]))) if (!set.has(name) && inApp.has(name)) problems.push(`src/styles/light.css lacks the sheet that sets ${name}: an invitation uses it.`);

// Every text a page can name before the whole language file is there has to be in the part it comes with.
const catalog = JSON.parse(text('src/lib/i18n/locales/en.json'));
const at = (words, key) => key.split('.').filter(Boolean).reduce((node, part) => node?.[part], words);
const light = lightPart(catalog);
for (const [files, comes, list] of [[door, (section) => DOOR_SECTIONS.includes(section), 'DOOR_SECTIONS'], [invitation, (section, key) => at(light, key) !== undefined, 'LIGHT_SECTIONS']]) {
	for (const file of files) for (const id of chunks.get(file)?.modules ?? []) {
		if (!/\/frontend\/src\/.*\.(?:svelte|ts)$/.test(id)) continue;
		for (const [, section, rest] of readFileSync(id, 'utf8').matchAll(/['"`]([a-z][a-z0-9_]*)\.([a-z0-9_.]*)/g)) {
			const key = `${section}.${rest}`;
			// `messages.${kind}` counts, and so does a whole key; an event name or a file name does not.
			if (section in catalog && at(catalog, key) !== undefined && !comes(section, key)) problems.push(`${list} in src/lib/i18n/door/sections.ts lacks "${section}": ${id.replace(/.*\/frontend\//, '')} uses ${key}`);
		}
	}
}

// The language files are cut in two by the build (`appMessages` in scripts/first-visit-build.ts). No text may be lost by
// that, the app has to have every text its own files say, and whatever says another one waits for it.
const keysOf = (words, above = '') => Object.entries(words).flatMap(([name, text]) => text && typeof text === 'object' ? keysOf(text, `${above}${name}.`) : [above + name]);
for (const [code, files] of Object.entries(visit.languages)) {
	const whole = JSON.parse(text(`src/lib/i18n/locales/${code}.json`)), parts = {};
	for (const part of ['app', 'later']) {
		const [file] = files[part].map(plain).filter((path) => chunks.get(path)?.modules.some((id) => id.endsWith(`/i18n/${part}/${code}.ts`)));
		parts[part] = new Set(file ? keysOf(Object.values(await import(pathToFileURL(`${root}build/${file}`).href)).find((value) => value && typeof value === 'object') ?? {}) : []);
		if (!parts[part].size) problems.push(`The ${part} part of the language ${code} is empty or gone: this check no longer finds what it should measure.`);
	}
	const has = (key) => DOOR_SECTIONS.includes(key.split('.')[0]) || parts.app.has(key);
	const ofOnePage = (key) => SECTIONS_OF_ONE_PAGE.includes(key.split('.')[0]);
	const lost = keysOf(whole).filter((key) => !has(key) && !parts.later.has(key) && !ofOnePage(key));
	if (lost.length) problems.push(`The build lost ${lost.length} texts of the language ${code}: ${lost.slice(0, 5).join(', ')}`);
	if (code !== 'en') continue;
	const missing = (files, except = () => false) => files.flatMap((file) => chunks.get(file)?.modules ?? []).filter((id) => /\/frontend\/src\/.*\.(?:svelte|ts)$/.test(id) && !/\/src\/lib\/i18n\//.test(id)).flatMap((id) => textKeys(readFileSync(id, 'utf8'), catalog).filter((key) => !has(key) && !except(key)).map((key) => `${key} (${id.replace(/.*\/frontend\//, '')})`));
	for (const lack of missing([...app])) problems.push(`The app opens without a text that it says: ${lack}`);
	const needs = new Map();
	const opensSetUp = holding(/\/src\/lib\/firstSteps\/FirstSteps\.svelte$/);
	const comesAlong = (file) => (key) => ofOnePage(key) || (opensSetUp.includes(file) && FIRST_SECTIONS.includes(key.split('.')[0]));
	const waitsFor = (file) => { if (!needs.has(file)) needs.set(file, missing([...withImports([file])].filter((one) => !app.has(one) && !door.has(one)), comesAlong(file))); return needs.get(file); };
	const waits = (file) => waitsFor(file).length > 0;
	// Somebody sets up a new server on one bar: these words were a quarter of a minute of looking at nothing.
	for (const word of setUp.flatMap(waitsFor)) problems.push(`The set-up of a new server waits for the words of every other screen, because of ${word}.`);
	if (visit.room.map(plain).some(waits)) problems.push('The small room after an invitation waits for the words of every other screen.');
	for (const word of project.flatMap(waitsFor)) problems.push(`The board of a project waits for the words of every other screen, because of ${word}.`);
	let gated = 0;
	for (const file of chunks.keys()) for (const [, before, path] of readFileSync(`${root}build/${file}`, 'utf8').matchAll(/(.{0,20})\bimport\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) {
		const target = [...chunks.keys()].find((one) => one.split('/').at(-1) === path.split('/').at(-1));
		if (target && opensSetUp.includes(target) && before.endsWith('__wabiWithWords(')) problems.push('The set-up of a new server waits for words that it brings itself (`appMessages` in scripts/first-visit-build.ts).');
		if (!target || /\/nodes\//.test(target) || !waits(target)) continue;
		gated++;
		if (!before.endsWith('__wabiWithWords(')) problems.push(`${file} opens ${path} without waiting for its words.`);
	}
	if (gated < 20) problems.push(`Only ${gated} screens wait for their words: this check no longer finds what it should measure.`);
}

if (problems.length) {
	console.error(`\n${[...new Set(problems)].join('\n')}`);
	process.exit(1);
}
