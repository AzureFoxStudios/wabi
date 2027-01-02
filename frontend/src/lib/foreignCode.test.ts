/**
 * Program code from another host runs with everything the signed-in person may do. Wabi
 * serves its own: these tests read the source and the content rules, and fail when code,
 * a worker, WebAssembly or a font is loaded from somewhere else again. A package belongs in
 * package.json. docs/plans/2026-12-23-code-from-wabi-only.md lists what was found.
 * They know the usual spellings only; `model-engine-browser-smoke.mjs` watches a real browser.
 */
import { expect, test } from 'bun:test';
import { Glob } from 'bun';
import { withoutComments } from './withoutComments';

const FRONTEND = new URL('../../', import.meta.url).pathname;
const text = (path: string) => Bun.file(path).text();

const WAYS: { way: string; find: RegExp }[] = [
	{ way: 'a host that hands out packages', find: /\b(?:esm\.(?:sh|run)|unpkg\.com|jsdelivr\.net|cdnjs\.|skypack\.dev|jspm\.(?:io|dev)|ga\.jspm|deno\.land|esm\.town|statically\.io|raw\.githack|rawgit)|gstatic\.com/i },
	{ way: 'a font host', find: /fonts\.(?:googleapis|gstatic|bunny)|use\.typekit/i },
	{ way: 'an address of code or a font', find: /(?:https?:)?\/\/[\w.-]+\.[a-z]{2,}\/[^\s"'`)<>]*\.(?:m?js|wasm|css|woff2?|ttf|otf)\b/i },
	{ way: 'import of an address', find: /\bimport\s*(?:\(\s*)?(?:\/\*.*?\*\/\s*)?["'`](?:https?:)?\/\/|\bfrom\s*["'](?:https?:)?\/\//i },
	{ way: 'import of something worked out', find: /\bimport\(\s*(?:\/\*.*?\*\/\s*)?(?:(?!\/\*)[^\s"'`/)]|`[^`]*\$\{)/ },
	{ way: 'a worker or worklet by address', find: /(?:new (?:Shared)?Worker|importScripts|addModule)\(\s*(?!new URL\(\s*['"]\.)[^\s)]/ },
	{ way: 'WebAssembly by address', find: /WebAssembly\.\w+Streaming\(|\+\s*["'`][^"'`\s]*\.(?:m?js|wasm)["'`]|\$\{[^}]+\}\/[^`\s]*\.(?:m?js|wasm)`/ },
	{ way: 'an import map', find: /type\s*=\s*["']importmap/i },
	{ way: 'a script element', find: /createElement(?:<[^>]*>)?\(\s*["'`](?:script|link)["'`]|<script[^>]*\ssrc\s*=/i },
	{ way: 'a style sheet by address', find: /@import\s+(?:url\()?["']?(?:https?:)?\/\/|<link(?=[^>]*rel=["']?stylesheet)(?=[^>]*href=["']?(?:https?:)?\/\/)/i },
	{ way: 'a font by address', find: /@font-face[^}]*url\(\s*["']?(?:https?:)?\/\/|new FontFace\([^)]*(?:https?:)?\/\//i }
];
const EXPLAINED: Record<string, string> = {
	'src/app.html: a script element': "Asks early for this build's own files (scripts/build.mjs writes their names into the page). Never an address of another host.",
	'src/lib/components/plugins/YouTubeWatchEmbed.svelte: a script element': "YouTube's own remote control for its player, when somebody opens the shared queue. Still a program of another host.",
	'src/lib/wabidbMediaRelay.ts: a worker or worklet by address': 'The sound decoder of this build, put together as a blob: address.',
	'src/lib/myAi.ts: WebAssembly by address': "The line a member pastes into a terminal to connect their computer. The page only shows it. The file is this server's own (static/computer/).",
	'src/lib/loadLater.ts: import of something worked out': 'The address this build gave one of its own scripts (KaTeX, the colors of code), with a number behind it, because a browser does not ask twice for a script it lost.',
	'src/lib/formulas.ts: a script element': 'The styles of KaTeX in this build, asked for again when they got lost.',
	'src/lib/effects/importEffect.ts: import of something worked out': 'A file the person picked on this device, as a blob: address.'
};

export function foreignCode(source: string): string[] {
	const code = withoutComments(source);
	return WAYS.filter(({ find }) => find.test(code)).map(({ way }) => way);
}

test('it knows code from another host when it sees it', () => {
	for (const [line, way] of [
		["const THREE_BASE = 'https://esm.sh/three@0.181.1';", WAYS[0].way],
		["fetch('https://cdn.jsdelivr.net/npm/x/dist/x.wasm')", WAYS[2].way],
		["fetch('https://files.example/engine/v2.wasm')", WAYS[2].way],
		["const m = await import('https://files.example/engine')", WAYS[3].way],
		["import x from 'https://files.example/engine';", WAYS[3].way],
		['const m = await import(/* @vite-ignore */ url);', WAYS[4].way],
		['const m = await import(url);', WAYS[4].way],
		['const m = await import(`${BASE}/x`);', WAYS[4].way],
		["new Worker('https://files.example/w')", WAYS[5].way],
		['new Worker(workerUrl)', WAYS[5].way],
		["new Worker(new URL('https://files.example/worker'))", WAYS[5].way],
		["fetch(CDN + '/occt.wasm')", WAYS[6].way],
		['WebAssembly.instantiateStreaming(fetch(ADDRESS))', WAYS[6].way],
		['workerSrc = `https://${CDN}/pdf.worker.min.js`', WAYS[6].way],
		['<script type="importmap">', WAYS[7].way],
		["loader.setDecoderPath('https://www.gstatic.com/draco/v1/decoders/')", WAYS[0].way],
		["document.createElement('script')", WAYS[8].way],
		["document.createElement<HTMLScriptElement>('script')", WAYS[8].way],
		["document.createElement('link')", WAYS[8].way],
		['<script defer src="/x.js"></script>', WAYS[8].way],
		['<!-- old --><script src="https://files.example/x.js"></script>', WAYS[8].way],
		['/* old */ const m = await import(url);', WAYS[4].way],
		['	 */ const m = await import(url);', WAYS[4].way],
		['	*parts() { yield import(url); }', WAYS[4].way],
		["@import url('https://files.example/a');", WAYS[9].way],
		['<link href="https://files.example/a" rel="stylesheet">', WAYS[9].way],
		["@font-face { src: url(https://files.example/a) }", WAYS[10].way]
	] as const) expect([line, foreignCode(line).includes(way)]).toEqual([line, true]);
	for (const fine of ["await import('three')", "await import('./x.ts')", "new Worker(new URL('./w.ts', import.meta.url))", "import a from '$lib/a';", '<a href="https://example.com/page">'])
		expect([fine, foreignCode(fine)]).toEqual([fine, []]);
});

test('Wabi loads no program code and no font from another host', async () => {
	const found: string[] = [];
	for (const pattern of ['src/**/*.{ts,js,svelte,html,css}', 'static/*.{js,html}']) for await (const path of new Glob(pattern).scan(FRONTEND)) {
		if (/\.test\.ts$|\.d\.ts$|\.fixture\.mjs$/.test(path)) continue;
		found.push(...foreignCode(await text(FRONTEND + path)).map((way) => `${path}: ${way}`));
	}
	expect(found.filter((line) => !EXPLAINED[line])).toEqual([]);
	expect(Object.keys(EXPLAINED).filter((line) => !found.includes(line))).toEqual([]); // no entry nothing needs
});

test('the content rules let in no other host either', async () => {
	const youtube = ['https://www.youtube.com', 'https://www.youtube-nocookie.com'];
	// Cloudflare adds its own counter to the page for an operator who switched that on there.
	const cloudflare = 'https://static.cloudflareinsights.com';
	// Nothing loads from there any more; the owner decides when that file changes, because the live server uses it.
	const ownersFile = { name: 'Caddyfile.tunnel', still: 'https://esm.sh' };
	const rules: Record<string, string> = { 'src-tauri/tauri.conf.json': JSON.parse(await text(`${FRONTEND}../src-tauri/tauri.conf.json`)).app.security.csp };
	for await (const file of new Glob('Caddyfile*').scan(`${FRONTEND}..`)) {
		const policies = [...(await text(`${FRONTEND}../${file}`)).matchAll(/^\s*Content-Security-Policy "([^"]*)"/gm)];
		expect([file, policies.length]).toEqual([file, 1]);
		rules[file] = policies[0][1];
	}
	expect(Object.keys(rules).sort()).toEqual(['Caddyfile.example', 'Caddyfile.proxy', 'Caddyfile.tunnel', 'Caddyfile.tunnel-edge', 'src-tauri/tauri.conf.json']);
	for (const [file, policy] of Object.entries(rules)) {
		const parts = new Map(policy.split(';').map((rule) => { const [name, ...values] = rule.trim().split(/\s+/); return [name, values] as const; }));
		const hosts = (name: string) => (parts.get(name) ?? parts.get('default-src')!).filter((value) => !/^'.*'$|^(?:blob|data):$/.test(value));
		const scripts = file.startsWith('src-tauri') ? [] : file.includes('tunnel') ? [cloudflare, ...youtube, ...(file === ownersFile.name ? [ownersFile.still] : [])] : youtube;
		expect([file, hosts('script-src').sort()]).toEqual([file, [...scripts].sort()]);
		for (const name of ['script-src-elem', 'worker-src', 'style-src', 'font-src', 'object-src'])
			if (parts.has(name)) expect([file, name, hosts(name)]).toEqual([file, name, []]);
		expect([file, parts.get('script-src')!.some((value) => /^(?:blob|data):$/.test(value))]).toEqual([file, false]);
	}
});
