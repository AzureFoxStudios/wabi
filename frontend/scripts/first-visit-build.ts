// What a production build does so that the first visit is short. Used by vite.config.ts.
// Why, and what each part brought: docs/plans/2026-12-23-first-visit.md.
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';
import { DOOR_SECTIONS, doorPart, FIRST_SECTIONS, OPENING_SECTIONS } from '../src/lib/i18n/door/sections';

const PARTS = { door: DOOR_SECTIONS, opening: OPENING_SECTIONS, first: FIRST_SECTIONS };

/** Leaves only the sign-in page's parts of a language file in src/lib/i18n/door/*.ts, the opening page's in opening/*.ts and those of a new server's set-up in first/*.ts. */
export function doorMessages(): Plugin {
	return {
		name: 'wabi-door-messages',
		apply: 'build',
		enforce: 'pre',
		load(id) {
			const [, page, code] = /\/src\/lib\/i18n\/(door|opening|first)\/([a-z]{2,3})\.ts$/.exec(id.replaceAll('\\', '/')) ?? [];
			if (!code) return null;
			const file = new URL(`../src/lib/i18n/locales/${code}.json`, import.meta.url);
			this.addWatchFile(file.pathname);
			return `export default JSON.parse(${JSON.stringify(JSON.stringify(doorPart(JSON.parse(readFileSync(file, 'utf8')), PARTS[page as keyof typeof PARTS])))});`;
		}
	};
}

/**
 * The bundler gives nearly every shared file a chunk of its own: 145 files before one could type on
 * the sign-in page. Over HTTP/1.1 a browser fetches six at a time, so each six cost a round trip.
 * These groups put what is always loaded together into one file each:
 *
 * - `frame`: what every page needs (the start of the app and the root layout);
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
const DOOR = [/\/src\/routes\/\+page\.svelte$/];
const APP = [/\/src\/lib\/components\/(LayoutRouter|RightPanel|QuickScratchpad|JumpPalette)\.svelte$/];
const OWN_PAGES = [/\/src\/routes\/(?!detached\/|showcase\/|personal\/|__)[^/]+\/.*\+page\.svelte$/, /\/src\/lib\/effects\/(MouseFeeler|AmbientBackground)\.svelte$/];
const FIRST = [/\/src\/lib\/firstSteps\/(?:(?:FirstSteps|Building|Ready)\.svelte|build\.ts)$/];
const GROUPS: Group[] = [
	{ name: 'frame', roots: [/\/generated\/client-optimized\/app\.js$/, /\/kit\/src\/runtime\/client\/entry\.js$/, /\/src\/routes\/\+layout\.(svelte|ts)$/, /\/src\/routes\/\+error\.svelte$/] },
	{ name: 'small', roots: DOOR, sharedWith: OWN_PAGES },
	{ name: 'door', roots: DOOR },
	{ name: 'pages', roots: APP, sharedWith: OWN_PAGES },
	{ name: 'first', roots: APP, sharedWith: FIRST },
	{ name: 'window', roots: APP, sharedWith: [/\/src\/routes\/detached\/\+page\.svelte$/] },
	{ name: 'app', roots: APP }
];

/** Files the first page can ask for before the scripts that would ask for them have arrived: the sign-in page, an invitation, the opening page, the app behind them, and what plays a flow map. */
export interface VisitFiles { door: string[]; join: string[]; opening: string[]; app: string[]; flow: string[]; flowWindows: string[]; languages: Record<string, { door: string[]; app: string[] }> }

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
				for (const id of neededBy(roots)) if (!groupOf.has(id) && (!shared || shared.has(id))) groupOf.set(id, name);
			}
		},
		// scripts/build.mjs writes this list into index.html and does not publish the file itself.
		generateBundle: {
			order: 'post',
			handler(_options, bundle) {
				if (this.environment.name !== 'client') return;
				const chunks = Object.values(bundle).filter((output) => output.type === 'chunk');
				const filesOf = (...wanted: RegExp[]) => {
					const files = new Set<string>();
					const waiting = wanted.map((module) => {
						const found = chunks.find((chunk) => Object.keys(chunk.modules).some((id) => module.test(id.replaceAll('\\', '/'))) || module.test((chunk.facadeModuleId ?? '').replaceAll('\\', '/')));
						if (!found) this.error(`First visit: no file holds ${module}`);
						return found;
					});
					for (let chunk; (chunk = waiting.pop()); ) {
						if (files.has(chunk.fileName)) continue;
						files.add(chunk.fileName);
						for (const css of chunk.viteMetadata?.importedCss ?? []) files.add(css);
						waiting.push(...chunk.imports.map((file) => bundle[file]).filter((output) => output?.type === 'chunk'));
					}
					return [...files].map((file) => `/${file}`);
				};
				const door = filesOf(/\/client-optimized\/nodes\/0\.js$/, /\/client-optimized\/nodes\/1\.js$/, /\/client-optimized\/nodes\/2\.js$/);
				const join = filesOf(/\/client-optimized\/nodes\/0\.js$/, /\/client-optimized\/nodes\/1\.js$/, /\/src\/routes\/join\/\+page\.svelte$/);
				const opening = filesOf(/\/client-optimized\/nodes\/0\.js$/, /\/client-optimized\/nodes\/1\.js$/, /\/src\/routes\/opening\/\+page\.svelte$/);
				const app = filesOf(/\/src\/lib\/components\/LayoutRouter\.svelte$/, /\/src\/lib\/components\/RightPanel\.svelte$/, /\/src\/lib\/prismGrammars\.ts$/, /\/src\/lib\/prism\.ts$/).filter((file) => !door.includes(file));
				const words = (code: string) => filesOf(new RegExp(`/src/lib/i18n/locales/${code}\\.json$`)).filter((file) => !door.includes(file));
				const languages: VisitFiles['languages'] = { en: { door: [], app: words('en') } };
				for (const code of ['es', 'th']) languages[code] = { door: filesOf(new RegExp(`/src/lib/i18n/door/${code}\\.ts$`)).filter((file) => !door.includes(file)), app: words(code) };
				// Nobody asks for these on a visit. They are named here so that they can be asked for again (src/lib/flow/load.ts).
				const flow = filesOf(/\/src\/lib\/flow\/FlowCard\.svelte$/).filter((file) => !door.includes(file) && !app.includes(file));
				const flowWindows = filesOf(/\/src\/lib\/flow\/FlowMaker\.svelte$/, /\/src\/lib\/flow\/FlowSend\.svelte$/, /\/src\/lib\/flow\/board\.ts$/).filter((file) => ![door, app, flow].some((files) => files.includes(file)));
				this.emitFile({ type: 'asset', fileName: 'wabi-first-visit.json', source: JSON.stringify({ door, join, opening, app, flow, flowWindows, languages } satisfies VisitFiles, null, 2) });
			}
		},
		outputOptions(options) {
			if (this.environment.name !== 'client') return null;
			return { ...options, codeSplitting: { groups: GROUPS.map(({ name }, at) => ({ name, priority: GROUPS.length - at, test: (id: string) => groupOf.get(id) === name })) } };
		}
	};
}
