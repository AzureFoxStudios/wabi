// Set-up shared by the browser check scripts that serve Wabi components from their own small Vite
// server. Keep it to things several of them need.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, join } from 'node:path';
import { createServer as createViteServer } from 'vite';

const src = fileURLToPath(new URL('../src/', import.meta.url));

/** What vite.config.ts and SvelteKit give the real app; a page with configFile: false has neither. */
const appAliases = {
	$lib: `${src}lib`,
	'@wabi/workspace-sheets': `${src}lib/workspaces/sheets/addon.ts`,
	'@wabi/workspace-present': `${src}lib/workspaces/present/addon.ts`
};

const aliasList = aliases => Array.isArray(aliases) ? aliases
	: Object.entries(aliases ?? {}).map(([find, replacement]) => ({ find, replacement }));

/**
 * Module path of what +layout.svelte does before any screen of the app shows: the stylesheets, in its
 * order, and the language (without it every label throws "Cannot format a message without first
 * setting the initial locale"). Load it before the module that mounts a component:
 * `<script type="module" src="${appPage}"></script>`, or `import '${appPage}';` first in an entry.
 * Served by createServer below to pages with configFile: false.
 */
export const appPage = '/__app_page.js';

const appPagePlugin = {
	name: 'wabi-app-page', enforce: 'pre',
	resolveId(id) { if (id === appPage) return '\0wabi-app-page'; },
	load(id) {
		if (id !== '\0wabi-app-page') return;
		const styles = [...readFileSync(`${src}routes/(app)/+layout.svelte`, 'utf8').matchAll(/import '\.\.\/\.\.\/(styles\/[^']+\.css)';/g)];
		if (!styles.length) throw new Error('(app)/+layout.svelte imports no stylesheet; update appPage in browser-check-setup.mjs');
		return [...styles.map(([, file]) => `import '/src/${file}';`), "import { initI18n } from '/src/lib/i18n/index.ts';", 'initI18n();'].join('\n');
	}
};

/** Not the server.watch option: SvelteKit's own settings are merged over it and turn watching on again. */
const noWatching = { name: 'wabi-no-watching', configResolved(config) { config.server.watch = null; } };

/** Worktrees often share one node_modules through a link. Vite serves only files inside the project: it refused the fonts in there, and pages got other ones without a word. */
const linkedPackages = {
	name: 'wabi-linked-packages',
	configResolved(config) {
		const packages = join(config.root, 'node_modules');
		if (existsSync(packages)) config.server.fs.allow.push(realpathSync(packages));
	}
};

/**
 * Vite's createServer for a browser check. Same options, plus:
 * - The app's aliases, behind any the check sets itself, and every package the app imports bundled
 *   before the first page load. Vite otherwise finds packages while the page runs, and then either
 *   reloads it in the middle of a check or leaves it blank ("504 Outdated Optimize Dep").
 *   The search follows a check's stand-ins, so the one behind the socket module is named.
 *   It doesn't look into workers either, so the one that only the spreadsheet's worker imports is named.
 * - Packages behind a link are served too (fonts).
 * - No file watching. SvelteKit rewrites .svelte-kit whenever a full-app server starts, and a
 *   watching neighbour then reloads its page in the middle of a check.
 * - A dependency cache of its own, because two servers must not rebuild one cache at the same time.
 *   run-browser-checks.mjs gives each lane a directory: scripts running the app's own
 *   vite.config.ts share the lane's copy, the others get one each. Run by hand, Vite's default
 *   (node_modules/.vite) applies.
 */
export function createServer(options) {
	const ownPage = options.configFile === false;
	const lane = process.env.WABI_SMOKE_VITE_CACHE;
	const name = ownPage || options.plugins ? basename(process.argv[1]) : 'app';
	return createViteServer({
		logLevel: 'error', // Svelte's compile warnings would bury the failure
		...options,
		...(ownPage && { resolve: { ...options.resolve, alias: [...aliasList(options.resolve?.alias), ...aliasList(appAliases)] } }),
		plugins: [noWatching, linkedPackages, ...(ownPage ? [appPagePlugin] : []), ...(options.plugins ?? [])],
		optimizeDeps: options.optimizeDeps ?? (ownPage ? { entries: ['src/routes/**/+*.svelte'], include: ['socket.io-client'] } : { include: ['xlsx'] }),
		cacheDir: options.cacheDir ?? (lane ? join(lane, name) : undefined)
	});
}
