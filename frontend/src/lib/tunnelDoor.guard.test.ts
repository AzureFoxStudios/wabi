/**
 * Over private access a request without the key is turned away. `tunnelDoor.ts`
 * adds it to every kind of request in `COVERED`. This reads the source text and
 * fails when one of the other ways in `OTHER_WAYS` appears, which would work
 * everywhere except over the tunnel. It knows only their usual spellings. Teach `tunnelDoor.ts` the new way, or list
 * the place in `EXPLAINED` with the reason it never loads from the server.
 */
import { expect, test } from 'bun:test';
import { Glob } from 'bun';

const SRC = new URL('../', import.meta.url).pathname;
const COVERED = 'fetch, Request, XMLHttpRequest, WebSocket, img, source, video, audio, track, input, link, svg image and use, srcset, poster, style, url() set on a style, innerHTML, {@html}';

const OTHER_WAYS: { way: string; find: RegExp }[] = [
	{ way: 'worker', find: /new (?:Shared)?Worker\(/ },
	{ way: 'EventSource', find: /new EventSource\(/ },
	{ way: 'WebTransport', find: /new WebTransport\(/ },
	{ way: 'sendBeacon', find: /sendBeacon\s*\(/ },
	{ way: 'Audio(address)', find: /new Audio\(\s*[^)\s]/ },
	{ way: 'font by address', find: /new FontFace\([^,]+,\s*[`'"]url|new FontFace\([^,]+,\s*(?!buffer)\w+/ },
	{ way: 'frame', find: /<(?:iframe|embed)\b|<object\s+\w+=|createElement\(['"](?:iframe|embed|object|script)['"]/ },
	{ way: 'markup past innerHTML', find: /insertAdjacentHTML|createContextualFragment|document\.write\(|setHTMLUnsafe|\.outerHTML\s*=[^=]|shadowRoot\.innerHTML|attachShadow/ },
	{ way: 'style property', find: /\.style\.(?!setProperty|cssText)\w+\s*=[^=;]*url\(|\.style\s*=\s*[`'"]|\.style\.background(?:Image)?\s*=[^=]/ },
	{ way: 'style sheet', find: /insertRule|replaceSync|adoptedStyleSheets|new CSSStyleSheet|createElement\(['"]style['"]/ },
	{ way: 'import by address', find: /\bimport\((?:\/\*.*?\*\/\s*)?(?!\s*(?:\/\*.*?\*\/\s*)?['"`])\s*\w/ },
	{ way: 'importScripts', find: /importScripts\(/ },
	{ way: 'worklet', find: /\.addModule\(/ },
	{ way: 'svg address property', find: /\.baseVal\s*=[^=]/ },
	{ way: 'form', find: /\.action\s*=[^=]|<form[^>]*\baction=|\.submit\(\)/ },
	{ way: 'media session picture', find: /new MediaMetadata\(/ },
	{ way: 'style by Object.assign', find: /Object\.assign\([\w.]*\.style\b/ },
	{ way: 'page address', find: /location\.(?:href\s*=[^=]|assign\(|replace\()/ },
	{ way: 'fetch kept before the key', find: /=\s*(?:window|globalThis)\.fetch\b|\bfetch\.bind\(/ },
	{ way: 'media track', find: /new MediaSource\(|registerProtocolHandler|setSinkId\(\s*['"]http/ }
];
const ownFile = 'It loads a part of the app itself, not of a server.';
const ownPage = 'It goes to a page of the app itself.';
/** `where` starts the line the test prints. */
const EXPLAINED: { where: string; why: string }[] = [
	{ where: 'lib/callBackgroundSupport.ts: media session', why: 'It names the call and has no picture.' },
	{ where: 'lib/cad/occtCad.worker.ts: import', why: 'The 3D engine, from its own site.' },
	{ where: 'lib/components/Chat.svelte: page', why: ownPage },
	{ where: 'lib/components/GlanceHost.svelte: frame', why: 'The desktop app lets in no frame of a server or of another site; the web version has no tunnel.' },
	{ where: 'lib/components/LinkPreview.svelte: frame', why: 'The desktop app lets in no frame of a server or of another site; the web version has no tunnel.' },
	{ where: 'lib/components/map/MapViewportDetails.svelte: frame', why: 'The desktop app lets in no frame of a server or of another site; the web version has no tunnel.' },
	{ where: 'lib/components/ModelViewportTab.svelte: frame', why: 'The desktop app lets in no frame of a server or of another site; the web version has no tunnel.' },
	{ where: 'lib/components/plugins/SpotifyControlsEmbed.svelte: frame', why: 'The desktop app lets in no frame of a server or of another site; the web version has no tunnel.' },
	{ where: 'lib/components/plugins/YouTubeWatchEmbed.svelte: frame', why: 'The desktop app lets in no frame of a server or of another site; the web version has no tunnel.' },
	{ where: 'lib/components/LoreChannel.svelte: frame', why: 'A blob: address; the file was fetched before.' },
	{ where: 'lib/components/plugins/ModelViewer3D.svelte: worker', why: 'It gives the worker its address with `urlForWorker` (checked below).' },
	{ where: 'lib/components/plugins/ModelViewer3D.svelte: import', why: 'The 3D engine, from its own site.' },
	{ where: 'lib/components/plugins/OcctCadViewer.svelte: import', why: 'The 3D engine, from its own site.' },
	{ where: 'lib/components/plugins/ThreeMFViewer.svelte: import', why: 'The 3D engine, from its own site.' },
	{ where: 'lib/components/plugins/model-loader.worker.ts: import', why: 'The 3D engine, from its own site.' },
	{ where: 'lib/components/plugins/OcctCadViewer.svelte: worker', why: 'It gives the worker the bytes of the drawing, not an address.' },
	{ where: 'lib/components/plugins/SteamJoinButton.svelte: page', why: 'steam://, which the desktop app does not offer.' },
	{ where: 'lib/games/GamesWorkspace.svelte: page', why: 'steam://, which the desktop app does not offer.' },
	{ where: 'lib/effects/EffectsTab.svelte: import', why: 'A file the person picked, as a blob: address.' },
	{ where: 'lib/desktopHosting.ts: page', why: ownPage },
	{ where: 'lib/savedServerActions.ts: page', why: ownPage },
	{ where: 'lib/styleNonce.ts: style sheet', why: 'It marks the style elements of the app; it writes no address.' },
	{ where: 'lib/workspaces/present/files.ts: style sheet', why: 'The print page, with its pictures inside it as data:.' },
	{ where: 'lib/workspaces/present/sceneExport.ts: style by', why: 'Sizes and colours; its pictures are loaded with an img.' },
	{ where: 'lib/wabidbMediaRelay.ts: worker', why: ownFile },
	{ where: 'lib/wabidbMediaRelay.ts: worklet', why: ownFile },
	{ where: 'lib/workspaces/sheets/workerClient.ts: worker', why: ownFile },
	{ where: 'routes/business/+page.svelte: page', why: ownPage },
	{ where: 'routes/detached/+page.svelte: page', why: ownPage },
	{ where: 'routes/personal/+page.svelte: page', why: ownPage },
	{ where: 'routes/showcase/+page.svelte: page', why: ownPage },
	{ where: 'routes/connect-ai/[id]/+page.svelte: page', why: 'It goes back to the AI program that asked, never to the server.' }
];

/** The requests of a worker leave without the page, so each worker that loads is named. */
const WORKERS_THAT_LOAD: Record<string, string> = {
	'lib/components/plugins/model-loader.worker.ts': 'ModelViewer3D gives it the address with `urlForWorker`.',
	'lib/cad/occtCad.worker.ts': 'The engine of the drawings, from its own site.'
};

async function sources(): Promise<[string, string][]> {
	const all: [string, string][] = [];
	for await (const path of new Glob('**/*.{ts,js,svelte,html}').scan(SRC)) {
		if (/\.test\.ts$|^lib\/tunnelDoor\.ts$|^lib\/showcase\/|^routes\/__|\.d\.ts$/.test(path)) continue;
		const text = await Bun.file(SRC + path).text();
		all.push([path, text.replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '').replace(/<!--[\s\S]*?-->/g, '')]);
	}
	return all.sort(([a], [b]) => (a < b ? -1 : 1));
}

test(`nothing loads but by a way that adds the key (${COVERED})`, async () => {
	const found = (await sources()).flatMap(([path, text]) => OTHER_WAYS.filter(({ find }) => find.test(text)).map(({ way }) => `${path}: ${way}`));
	expect(found.filter((line) => !EXPLAINED.some(({ where }) => line.startsWith(where)))).toEqual([]);
	// An entry nothing needs any more would hide the next mistake.
	expect(EXPLAINED.filter(({ where }) => !found.some((line) => line.startsWith(where))).map(({ where }) => where)).toEqual([]);
});

test('a worker that loads gets its address from the page', async () => {
	const loading = (await sources()).filter(([path, text]) => /worker\.ts$/i.test(path) && /\bfetch\(|XMLHttpRequest|WebSocket\(/.test(text)).map(([path]) => path);
	expect(loading).toEqual(Object.keys(WORKERS_THAT_LOAD).sort());
	const viewer = await Bun.file(`${SRC}lib/components/plugins/ModelViewer3D.svelte`).text();
	expect(viewer).toMatch(/postMessage\(\{ type: 'parse-stl', src: urlForWorker\(/);
});

test('the key is asked for before the app sends anything', async () => {
	const hooks = await Bun.file(`${SRC}hooks.client.ts`).text();
	const init = hooks.slice(hooks.indexOf('export const init'));
	const first = init.indexOf('await installTunnelDoor(');
	expect(first).toBeGreaterThan(0);
	expect(init.slice(0, first).match(/await (?!import\()\w+/g)).toBeNull();
	// The live connection keeps the browser's WebSocket from when it is loaded, so that must come later.
	expect(hooks).not.toMatch(/from '(?:\$lib\/socket|socket\.io-client)/);
});
