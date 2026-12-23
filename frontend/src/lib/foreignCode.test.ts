/**
 * Program code from another host runs with everything the signed-in person may do. Wabi
 * serves its own: these tests read the source and the content rules, and fail when code,
 * a worker, WebAssembly or a font is loaded from somewhere else again. A package belongs in
 * package.json. docs/plans/2026-12-23-code-from-wabi-only.md lists what was found.
 * They know the usual spellings only; `model-engine-browser-smoke.mjs` watches a real browser.
 */
import { expect, test } from 'bun:test';
import { Glob } from 'bun';

const FRONTEND = new URL('../../', import.meta.url).pathname;
const text = (path: string) => Bun.file(path).text();

const WAYS: { way: string; find: RegExp }[] = [
	{ way: 'a host that hands out packages', find: /\b(?:esm\.(?:sh|run)|unpkg\.com|jsdelivr\.net|cdnjs\.|skypack\.dev|jspm\.(?:io|dev)|ga\.jspm|deno\.land|esm\.town|statically\.io|raw\.githack|rawgit)/i },
	{ way: 'a font host', find: /fonts\.(?:googleapis|gstatic|bunny)|use\.typekit/i },
	{ way: 'an address of code or a font', find: /(?:https?:)?\/\/[\w.-]+\.[a-z]{2,}\/[^\s"'`)<>]*\.(?:m?js|wasm|css|woff2?|ttf|otf)\b/i },
	{ way: 'import of an address', find: /\bimport\s*(?:\(\s*)?(?:\/\*.*?\*\/\s*)?["'`](?:https?:)?\/\/|\bfrom\s*["'](?:https?:)?\/\//i },
	{ way: 'import of something worked out', find: /\bimport\(\s*(?:\/\*.*?\*\/\s*)?(?:(?!\/\*)[^\s"'`/)]|`[^`]*\$\{)/ },
	{ way: 'a worker or worklet by address', find: /(?:new (?:Shared)?Worker|importScripts|addModule)\(\s*["'`](?:https?:)?\/\//i },
	{ way: 'a script element', find: /createElement\(\s*["'`]script["'`]|<script[^>]*\ssrc\s*=/i },
	{ way: 'a style sheet by address', find: /@import\s+(?:url\()?["']?(?:https?:)?\/\/|<link[^>]*rel=["']?stylesheet[^>]*(?:https?:)?\/\//i },
	{ way: 'a font by address', find: /@font-face[^}]*url\(\s*["']?(?:https?:)?\/\/|new FontFace\([^)]*(?:https?:)?\/\//i }
];
const EXPLAINED: Record<string, string> = {
	'src/lib/components/plugins/YouTubeWatchEmbed.svelte: a script element': "YouTube's own remote control for its player, when somebody opens the shared queue. Still a program of another host.",
	'src/lib/effects/importEffect.ts: import of something worked out': 'A file the person picked on this device, as a blob: address.'
};

export function foreignCode(source: string): string[] {
	const code = source.replace(/^\s*(?:\/\/|\*|\/\*|<!--).*$/gm, '');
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
		["document.createElement('script')", WAYS[6].way],
		['<script defer src="/x.js"></script>', WAYS[6].way],
		["@import url('https://files.example/a');", WAYS[7].way],
		["@font-face { src: url(https://files.example/a) }", WAYS[8].way]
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
		const scripts = file.startsWith('src-tauri') ? [] : file.includes('tunnel') ? [cloudflare, ...youtube] : youtube;
		expect([file, hosts('script-src').sort()]).toEqual([file, [...scripts].sort()]);
		for (const name of ['script-src-elem', 'worker-src', 'style-src', 'font-src', 'object-src'])
			if (parts.has(name)) expect([file, name, hosts(name)]).toEqual([file, name, []]);
		expect([file, parts.get('script-src')!.some((value) => /^(?:blob|data):$/.test(value))]).toEqual([file, false]);
	}
});
