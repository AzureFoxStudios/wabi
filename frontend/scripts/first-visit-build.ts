// What a production build does so that the first visit is short. Used by vite.config.ts.
// Why, and what each part brought: docs/plans/2026-12-23-first-visit.md.
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';
import { textKeys, textsWith } from './text-keys.mjs';
import { DOOR_SECTIONS, doorPart, FIRST_SECTIONS, lightPart, LIGHT_SECTIONS, OPENING_SECTIONS, SECTIONS_OF_ONE_PAGE } from '../src/lib/i18n/door/sections';

const PARTS = { door: DOOR_SECTIONS, opening: OPENING_SECTIONS, first: FIRST_SECTIONS };

/** Leaves only the sign-in page's parts of a language file in src/lib/i18n/door/*.ts, an invitation's in light/*.ts, the opening page's in opening/*.ts and those of a new server's set-up in first/*.ts. The whole file, which comes with the app, goes without what only one page says. */
export function doorMessages(): Plugin {
	return {
		name: 'wabi-door-messages',
		apply: 'build',
		enforce: 'pre',
		load(id) {
			const [, kind, code] = /\/src\/lib\/i18n\/(door|light|opening|first|locales)\/([a-z]{2,3})\.(?:ts|json)$/.exec(id.replaceAll('\\', '/')) ?? [];
			if (!code) return null;
			const file = new URL(`../src/lib/i18n/locales/${code}.json`, import.meta.url);
			this.addWatchFile(file.pathname);
			const all = JSON.parse(readFileSync(file, 'utf8'));
			if (kind === 'locales') return JSON.stringify(doorPart(all, Object.keys(all).filter((section) => !SECTIONS_OF_ONE_PAGE.includes(section))));
			const part = kind === 'light' ? lightPart(all) : doorPart(all, PARTS[kind as keyof typeof PARTS]);
			// Every page has the light words in English already.
			if (kind === 'door' && code === 'en') for (const section of LIGHT_SECTIONS) delete part[section];
			return `export default JSON.parse(${JSON.stringify(JSON.stringify(part))});`;
		}
	};
}

/** What is on the screen once somebody is signed in, and the page it opens from. */
const OPENS_WITH_THE_APP = [
	/\/src\/routes\/\(app\)\/\+(?:layout|error|page)\.svelte$/, /\/src\/routes\/\+(?:layout\.ts|error\.svelte)$/,
	/\/src\/lib\/components\/(?:LayoutRouter|RightPanel|QuickScratchpad|JumpPalette)\.svelte$/,
	// A project opens with its board. Its few words come with the app, or the cards would wait for those of every other screen.
	/\/src\/lib\/components\/ProjectWorkspace\.svelte$/
];
const SET_UP = /\/src\/lib\/firstSteps\/FirstSteps\.svelte$/;
const isSource = (id: string) => /\/src\/.*\.(?:svelte|ts)$/.test(id) && !/\/node_modules\/|\/src\/lib\/i18n\//.test(id);

/**
 * A language file is a quarter of what the app loads, and three quarters of it are about screens nobody opens
 * in the first minute. So it comes in two parts: src/lib/i18n/app/*.ts with what the files of the app say
 * themselves, and right behind it later/*.ts with all the rest. Which text is which is read from the finished
 * files, so nobody keeps a list.
 *
 * Whatever says something of the second part is fetched on demand, and its import also waits for these words:
 * `import('./Sheets.js')` becomes `__wabiWithWords(import('./Sheets.js'))` (src/lib/i18n/index.ts). No screen can
 * forget it, and none ever shows the name of a text in its place. The pages in SvelteKit's own list are left out:
 * src/routes/+layout.ts waits for every word there.
 */
export function appMessages(): Plugin {
	const catalogs = new Map<string, Record<string, unknown>>();
	const catalog = (code: string) => {
		if (!catalogs.has(code)) catalogs.set(code, JSON.parse(readFileSync(new URL(`../src/lib/i18n/locales/${code}.json`, import.meta.url), 'utf8')));
		return catalogs.get(code) as Record<string, unknown>;
	};
	type Chunks = Record<string, { modules: object; imports: string[]; facadeModuleId?: string | null }>;
	const said = new Map<string, string[]>();
	const says = (id: string) => {
		const path = id.replaceAll('\\', '/');
		if (!isSource(path)) return [];
		if (!said.has(path)) said.set(path, textKeys(readFileSync(path, 'utf8'), catalog('en')));
		return said.get(path) as string[];
	};
	/** These files and all they cannot start without. */
	const withImports = (chunks: Chunks, files: string[]) => {
		const all = new Set<string>(), open = [...files];
		for (let file; (file = open.pop()); ) if (!all.has(file) && chunks[file]) { all.add(file); open.push(...chunks[file].imports); }
		return all;
	};
	/** The words of the sign-in page are here already, and a few pages bring their own. */
	const elsewhere = new Set<string>([...DOOR_SECTIONS, ...SECTIONS_OF_ONE_PAGE]);
	const comesAnyway = (key: string) => elsewhere.has(key.split('.')[0]);
	let chunksSeen: Chunks | undefined, atOnce = new Set<string>();
	/** The texts of everything that opens with the app. */
	const first = (chunks: Chunks) => {
		if (chunksSeen !== chunks) {
			chunksSeen = chunks;
			const holding = Object.keys(chunks).filter((file) => Object.keys(chunks[file].modules).some((id) => OPENS_WITH_THE_APP.some((root) => root.test(id.replaceAll('\\', '/')))));
			atOnce = new Set([...withImports(chunks, holding)].flatMap((file) => Object.keys(chunks[file].modules)).flatMap(says));
		}
		return atOnce;
	};
	return {
		name: 'wabi-app-messages',
		apply: 'build',
		enforce: 'pre',
		buildStart() { said.clear(); catalogs.clear(); chunksSeen = undefined; },
		load(id) {
			const [, part, code] = /\/src\/lib\/i18n\/(app|later)\/([a-z]{2,3})\.ts$/.exec(id.replaceAll('\\', '/')) ?? [];
			return code ? `export default JSON.parse("__WABI_WORDS_${part}_${code}__");` : null;
		},
		renderChunk: {
			order: 'post',
			handler(code, chunk, _options, meta) {
				const chunks = meta.chunks as Chunks;
				let changed = code.replace(/(["'`])__WABI_WORDS_(app|later)_([a-z]+)__\1/g, (_all, _quote, part: string, language: string) => {
					const early = first(chunks);
					return JSON.stringify(JSON.stringify(textsWith(catalog(language), (key) => !comesAnyway(key) && early.has(key) === (part === 'app'))));
				});
				/** The set-up of a new server opens with words of its own (src/lib/firstSteps/load.ts), and Settings says some of them too. */
				const bringsItself = (file: string, key: string) => (FIRST_SECTIONS as readonly string[]).includes(key.split('.')[0]) && Object.keys(chunks[file]?.modules ?? {}).some((id) => SET_UP.test(id.replaceAll('\\', '/')));
				const waits = (file: string) => {
					if (/\/nodes\/\d+\.js$/.test((chunks[file]?.facadeModuleId ?? '').replaceAll('\\', '/'))) return false;
					const early = first(chunks);
					return [...withImports(chunks, [file])].some((one) => Object.keys(chunks[one].modules).some((id) => says(id).some((key) => !comesAnyway(key) && !early.has(key) && !bringsItself(file, key))));
				};
				const gated = new Set(chunk.dynamicImports.filter(waits).map((file) => file.split('/').at(-1)));
				const done = new Set<string | undefined>();
				if (gated.size) changed = changed.replace(/\bimport\(\s*(["'`])([^"'`]+)\1\s*\)/g, (whole, _quote, path: string) => {
					const name = path.split('/').at(-1);
					if (!gated.has(name)) return whole;
					done.add(name);
					return `__wabiWithWords(${whole})`;
				});
				for (const name of gated) if (!done.has(name)) this.error(`Words: ${chunk.fileName} fetches ${name}, which has to wait for its words, but the import was not found in the code`);
				return changed === code ? null : { code: changed, map: null };
			}
		}
	};
}

/**
 * The bundler gives nearly every shared file a chunk of its own: 145 files before one could type on
 * the sign-in page. Over HTTP/1.1 a browser fetches six at a time, so each six cost a round trip.
 * These groups put what is always loaded together into one file each:
 *
 * - `frame`: what every page needs (the start of the app and the outermost layout and error page);
 * - `light`: what an invitation shares with the rest. It needs none of the groups below;
 * - `shell`: the layout of every other page;
 * - `door`:  what the page at `/` needs on top, with the sign-in form;
 * - `app`:   what opens after signing in, with the panels that are open then.
 *
 * A page of its own (the Allow page, the invitation, hosting, a window beside the app) shares a few
 * parts with the door or the app and must not fetch all of them for that, so those parts are taken
 * out first: `small` from the door, `pages` and `window` from the app. So does the set-up of a new
 * server, which opens before there is an app: `first`.
 *
 * Everything that is loaded later on demand keeps its own files.
 */
interface Group { name: string; roots: RegExp[]; sharedWith?: RegExp[] }
const INVITATION = [/\/src\/routes\/join\/\+layout\.svelte$/, /\/src\/routes\/join\/\+page\.svelte$/];
const SHELL = [/\/src\/routes\/\(app\)\/\+layout\.svelte$/, /\/src\/routes\/\(app\)\/\+error\.svelte$/];
const DOOR = [/\/src\/routes\/\(app\)\/\+page\.svelte$/];
const APP = [/\/src\/lib\/components\/(LayoutRouter|RightPanel|QuickScratchpad|JumpPalette)\.svelte$/, /\/src\/lib\/firstRoom\/appSide\.ts$/];
const OWN_PAGES = [/\/src\/routes\/\(app\)\/(?!detached\/|showcase\/|personal\/|__)[^/]+\/.*\+page\.svelte$/, /\/src\/lib\/effects\/(MouseFeeler|AmbientBackground)\.svelte$/];
const FIRST = [/\/src\/lib\/firstSteps\/(?:(?:FirstSteps|Building|Ready)\.svelte|build\.ts)$/];
const GROUPS: Group[] = [
	{ name: 'frame', roots: [/\/generated\/client-optimized\/app\.js$/, /\/kit\/src\/runtime\/client\/entry\.js$/, /\/client-optimized\/nodes\/[01]\.js$/] },
	{ name: 'light', roots: INVITATION, sharedWith: [...SHELL, ...DOOR, ...OWN_PAGES] },
	{ name: 'room', roots: [/\/src\/lib\/firstRoom\/open\.ts$/], sharedWith: [...SHELL, ...DOOR, ...APP] },
	{ name: 'shell', roots: SHELL },
	{ name: 'small', roots: DOOR, sharedWith: OWN_PAGES },
	{ name: 'door', roots: DOOR },
	{ name: 'pages', roots: APP, sharedWith: OWN_PAGES },
	{ name: 'first', roots: APP, sharedWith: FIRST },
	{ name: 'window', roots: APP, sharedWith: [/\/src\/routes\/\(app\)\/detached\/\+page\.svelte$/] },
	{ name: 'app', roots: APP }
];

/** Files the first page can ask for before the scripts that would ask for them have arrived: the sign-in page, an invitation, the small room after it, the opening page, the app behind them, and what plays a flow map. */
export interface VisitFiles { door: string[]; join: string[]; room: string[]; opening: string[]; app: string[]; flow: string[]; flowWindows: string[]; parts: Record<string, number[]>; partFiles: string[]; styles: Record<'door' | 'join' | 'opening' | 'other', string[]>; languages: Record<string, { door: string[]; light: string[]; app: string[]; later: string[] }> }

export function firstVisitChunks(): Plugin {
	const groupOf = new Map<string, string>();
	return {
		name: 'wabi-first-visit-chunks',
		apply: 'build',
		buildEnd() {
			groupOf.clear();
			const ids = [...this.getModuleIds()];
			/** The modules these roots cannot do without, themselves included. */
			const neededBy = (roots: RegExp[]) => {
				const needed = new Set<string>();
				const waiting = ids.filter((id) => roots.some((root) => root.test(id.replaceAll('\\', '/'))));
				for (let id; (id = waiting.pop()); ) {
					if (needed.has(id)) continue;
					needed.add(id);
					waiting.push(...(this.getModuleInfo(id)?.importedIds ?? []));
				}
				return needed;
			};
			for (const { name, roots, sharedWith } of GROUPS) {
				const shared = sharedWith && neededBy(sharedWith);
				// A sheet of src/styles that several pages share stays a file of its own: in `light` it would come
				// before the app's sheets on every page, and these would win over it.
				for (const id of neededBy(roots)) if (name !== 'light' || !/\/src\/styles\//.test(id.replaceAll('\\', '/'))) if (!groupOf.has(id) && (!shared || shared.has(id))) groupOf.set(id, name);
			}
		},
		// scripts/build.mjs writes this list into index.html and does not publish the file itself.
		generateBundle: {
			order: 'post',
			handler(_options, bundle) {
				if (this.environment.name !== 'client') return;
				const chunks = Object.values(bundle).filter((output) => output.type === 'chunk');
				const holding = (module: RegExp) => {
					const found = chunks.find((chunk) => Object.keys(chunk.modules).some((id) => module.test(id.replaceAll('\\', '/'))) || module.test((chunk.facadeModuleId ?? '').replaceAll('\\', '/')));
					if (!found) this.error(`First visit: no file holds ${module}`);
					return found;
				};
				const filesOf = (...wanted: RegExp[]) => {
					const files = new Set<string>();
					const waiting = wanted.map(holding);
					// A page is opened by a file of its own, often a single line that leads to the one with its code.
					// Unnamed here, each of them costs a round trip, one after the other.
					const isWanted = (id: string) => wanted.some((module) => module.test(id.replaceAll('\\', '/')));
					for (const chunk of chunks) {
						const node = chunk.facadeModuleId;
						if (node && /\/client-optimized\/nodes\/\d+\.js$/.test(node.replaceAll('\\', '/')) && [node, ...(this.getModuleInfo(node)?.importedIds ?? [])].some(isWanted)) waiting.push(chunk);
					}
					for (let chunk; (chunk = waiting.pop()); ) {
						if (files.has(chunk.fileName)) continue;
						files.add(chunk.fileName);
						for (const css of chunk.viteMetadata?.importedCss ?? []) files.add(css);
						waiting.push(...chunk.imports.map((file) => bundle[file]).filter((output) => output?.type === 'chunk'));
					}
					return [...files].map((file) => `/${file}`);
				};
				/** Their stylesheets, in the order they have in the page. The app's own come first there: the parts are made to win over them. */
				const stylesOf = (...wanted: RegExp[]) => {
					const layout = wanted.includes(SHELL[0]) ? holding(SHELL[0]).viteMetadata?.importedCss ?? [] : [];
					const styles = new Set([...layout].map((css) => `/${css}`)), seen = new Set<string>();
					const add = (chunk: (typeof chunks)[number]) => {
						if (seen.has(chunk.fileName)) return;
						seen.add(chunk.fileName);
						for (const file of chunk.imports) { const next = bundle[file]; if (next?.type === 'chunk') add(next); }
						for (const css of chunk.viteMetadata?.importedCss ?? []) styles.add(`/${css}`);
					};
					wanted.map(holding).forEach(add);
					return [...styles];
				};
				const frame = [/\/client-optimized\/nodes\/0\.js$/, /\/client-optimized\/nodes\/1\.js$/];
				const pages = { door: [...frame, ...SHELL, ...DOOR], join: [...frame, ...INVITATION], opening: [...frame, ...SHELL, /\/src\/routes\/\(app\)\/opening\/\+page\.svelte$/] };
				const [door, join, opening] = [pages.door, pages.join, pages.opening].map((roots) => filesOf(...roots));
				const styles = { door: stylesOf(...pages.door), join: stylesOf(...pages.join), opening: stylesOf(...pages.opening), other: stylesOf(...frame, ...SHELL) };
				const room = filesOf(/\/src\/lib\/firstRoom\/open\.ts$/).filter((file) => !join.includes(file));
				const app = filesOf(/\/src\/lib\/components\/LayoutRouter\.svelte$/, /\/src\/lib\/components\/RightPanel\.svelte$/, /\/src\/lib\/firstRoom\/appSide\.ts$/).filter((file) => !door.includes(file));
				const words = (code: string, part: 'app' | 'later') => filesOf(new RegExp(`/src/lib/i18n/${part}/${code}\\.ts$`)).filter((file) => !door.includes(file));
				const languages: VisitFiles['languages'] = { en: { door: [], light: [], app: words('en', 'app'), later: words('en', 'later') } };
				for (const code of ['es', 'th']) {
					const part = (kind: string) => filesOf(new RegExp(`/src/lib/i18n/${kind}/${code}\\.ts$`)).filter((file) => !door.includes(file));
					languages[code] = { door: part('door'), light: part('light'), app: words(code, 'app'), later: words(code, 'later') };
				}
				// Nobody asks for these on a visit. They are named here so that they can be asked for again (src/lib/flow/load.ts).
				const flow = filesOf(/\/src\/lib\/flow\/FlowCard\.svelte$/).filter((file) => !door.includes(file) && !app.includes(file));
				const flowWindows = filesOf(/\/src\/lib\/flow\/FlowMaker\.svelte$/, /\/src\/lib\/flow\/FlowSend\.svelte$/, /\/src\/lib\/flow\/board\.ts$/).filter((file) => ![door, app, flow].some((files) => files.includes(file)));
				// The same for every piece that comes when somebody opens it (src/lib/laterPart.ts): what it needs on top of the app, by its own file.
				const parts: VisitFiles['parts'] = {}, partFiles: string[] = [];
				for (const id of this.getModuleIds()) {
					if (!isSource(id.replaceAll('\\', '/'))) continue;
					const asked = [...readFileSync(id.replace(/\?.*/, ''), 'utf8').matchAll(/\blaterPart\(\(\) => import\('([^']+)'\)/g)].map((match) => match[1].split('/').at(-1) as string);
					for (const name of asked) {
						const piece = this.getModuleInfo(id)?.dynamicallyImportedIds.find((one) => one.replaceAll('\\', '/').endsWith(`/${name}`));
						if (!piece) { this.error(`First visit: ${id} brings ${name} later, but the bundler does not know it`); }
						const module = new RegExp(`${piece.replaceAll('\\', '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
						const files = filesOf(module).filter((file) => !door.includes(file) && !app.includes(file)).map((file) => {
							if (!partFiles.includes(file)) partFiles.push(file);
							return partFiles.indexOf(file);
						});
						for (const chunk of chunks) if (chunk.facadeModuleId === piece || Object.hasOwn(chunk.modules, piece)) parts[`/${chunk.fileName}`] = files;
					}
				}
				this.emitFile({ type: 'asset', fileName: 'wabi-first-visit.json', source: JSON.stringify({ door, join, room, opening, app, flow, flowWindows, parts, partFiles, styles, languages } satisfies VisitFiles, null, 2) });
			}
		},
		outputOptions(options) {
			if (this.environment.name !== 'client') return null;
			return { ...options, codeSplitting: { groups: GROUPS.map(({ name }, at) => ({ name, priority: GROUPS.length - at, test: (id: string) => groupOf.get(id) === name })) } };
		}
	};
}
