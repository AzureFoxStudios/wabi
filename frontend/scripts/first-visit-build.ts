// What a production build does so that the first visit is short. Used by vite.config.ts.
// Why, and what each part brought: docs/plans/2026-12-23-first-visit.md.
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';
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
const APP = [/\/src\/lib\/components\/(LayoutRouter|RightPanel|QuickScratchpad|JumpPalette)\.svelte$/];
const OWN_PAGES = [/\/src\/routes\/\(app\)\/(?!detached\/|showcase\/|personal\/|__)[^/]+\/.*\+page\.svelte$/, /\/src\/lib\/effects\/(MouseFeeler|AmbientBackground)\.svelte$/];
const FIRST = [/\/src\/lib\/firstSteps\/(?:(?:FirstSteps|Building|Ready)\.svelte|build\.ts)$/];
const GROUPS: Group[] = [
	{ name: 'frame', roots: [/\/generated\/client-optimized\/app\.js$/, /\/kit\/src\/runtime\/client\/entry\.js$/, /\/client-optimized\/nodes\/[01]\.js$/] },
	{ name: 'light', roots: INVITATION, sharedWith: [...SHELL, ...DOOR, ...OWN_PAGES] },
	{ name: 'shell', roots: SHELL },
	{ name: 'small', roots: DOOR, sharedWith: OWN_PAGES },
	{ name: 'door', roots: DOOR },
	{ name: 'pages', roots: APP, sharedWith: OWN_PAGES },
	{ name: 'first', roots: APP, sharedWith: FIRST },
	{ name: 'window', roots: APP, sharedWith: [/\/src\/routes\/\(app\)\/detached\/\+page\.svelte$/] },
	{ name: 'app', roots: APP }
];

/** Files the first page can ask for before the scripts that would ask for them have arrived: the sign-in page, an invitation, the opening page, the app behind them, and what plays a flow map. */
export interface VisitFiles { door: string[]; join: string[]; opening: string[]; app: string[]; flow: string[]; flowWindows: string[]; styles: Record<'door' | 'join' | 'opening' | 'other', string[]>; languages: Record<string, { door: string[]; light: string[]; app: string[] }> }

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
				const app = filesOf(/\/src\/lib\/components\/LayoutRouter\.svelte$/, /\/src\/lib\/components\/RightPanel\.svelte$/).filter((file) => !door.includes(file));
				const words = (code: string) => filesOf(new RegExp(`/src/lib/i18n/locales/${code}\\.json$`)).filter((file) => !door.includes(file));
				const languages: VisitFiles['languages'] = { en: { door: [], light: [], app: words('en') } };
				for (const code of ['es', 'th']) {
					const part = (kind: string) => filesOf(new RegExp(`/src/lib/i18n/${kind}/${code}\\.ts$`)).filter((file) => !door.includes(file));
					languages[code] = { door: part('door'), light: part('light'), app: words(code) };
				}
				// Nobody asks for these on a visit. They are named here so that they can be asked for again (src/lib/flow/load.ts).
				const flow = filesOf(/\/src\/lib\/flow\/FlowCard\.svelte$/).filter((file) => !door.includes(file) && !app.includes(file));
				const flowWindows = filesOf(/\/src\/lib\/flow\/FlowMaker\.svelte$/, /\/src\/lib\/flow\/FlowSend\.svelte$/, /\/src\/lib\/flow\/board\.ts$/).filter((file) => ![door, app, flow].some((files) => files.includes(file)));
				this.emitFile({ type: 'asset', fileName: 'wabi-first-visit.json', source: JSON.stringify({ door, join, opening, app, flow, flowWindows, styles, languages } satisfies VisitFiles, null, 2) });
			}
		},
		outputOptions(options) {
			if (this.environment.name !== 'client') return null;
			return { ...options, codeSplitting: { groups: GROUPS.map(({ name }, at) => ({ name, priority: GROUPS.length - at, test: (id: string) => groupOf.get(id) === name })) } };
		}
	};
}
