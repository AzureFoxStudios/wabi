// Uses real Markdown/sanitizer code in a headful browser; no fixture auth, user content, or
// backend changes are needed. Starts its own Vite server unless WABI_SMOKE_ORIGIN names one.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';

const vite = process.env.WABI_SMOKE_ORIGIN ? null
	: await createServer({ server: { host: '127.0.0.1', port: 0, open: false } });
await vite?.listen();

const browser = process.env.WABI_SMOKE_CDP_URL
	? await chromium.connectOverCDP(process.env.WABI_SMOKE_CDP_URL)
	: await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
const context = await browser.newContext();
try {
	const page = await context.newPage();
	page.setDefaultNavigationTimeout(90_000);
	await page.goto(process.env.WABI_SMOKE_ORIGIN || `http://127.0.0.1:${vite.httpServer.address().port}`);
	const result = await page.evaluate(async () => {
		await import('/@vite/client'); // sets the build constants app modules read, which the page may not have loaded yet
		const { parseMessage } = await import('/src/lib/markdown.ts');
		const source = '| Day | Gathering |\n| --- | --- |\n| Monday | Open studio |';
		const chatFirst = parseMessage(source);
		const wiki = parseMessage(source, [], { allowTables: true });
		const chatAgain = parseMessage(source);
		const document = new DOMParser().parseFromString(wiki, 'text/html');
		const unsafe = parseMessage('| Content |\n| --- |\n| <img src="x" onerror="alert(1)"> <a href="javascript:alert(1)">unsafe</a> <script>alert(1)</script> |', [], { allowTables: true });
		const unsafeDocument = new DOMParser().parseFromString(unsafe, 'text/html');
		const code = parseMessage('```text\nfirst\n  indented\n```', [], { allowTables: true });
		// Content that stays on the device. What looks like a formula in the address of a picture is part of the address.
		const pictures = (text) => [...new DOMParser().parseFromString(parseMessage(text, [], { remoteImages: false }), 'text/html').querySelectorAll('img')].map(image => image.getAttribute('src'));
		const elsewhere = (address) => { try { return new URL(address, location.href).origin !== location.origin; } catch { return false; } };
		const addresses = ['https://files.example/$a$.gif', '/$a$.gif', String.raw`/\(x.files.example\)`, String.raw`/\[x.files.example\]`, String.raw`/\begin{a}.files.example/p.gif\end{a}`];
		return {
			keptPictures: addresses.flatMap(address => pictures(`![a](${address})`)),
			keptElsewhere: addresses.flatMap(address => pictures(`![a](${address})`)).filter(elsewhere),
			keptFormula: parseMessage('a $x$ b', [], { remoteImages: false }).includes('<wabi-math class="is-coming">x</wabi-math>'),
			headers: [...document.querySelectorAll('th')].map(node => node.textContent),
			cells: [...document.querySelectorAll('td')].map(node => node.textContent),
			chatApart: chatFirst === chatAgain && chatAgain.includes('class="md-table"') && !wiki.includes('md-table'),
			chatKept: parseMessage(source, [], { remoteImages: false }) === chatFirst,
			unsafeTags: unsafeDocument.querySelectorAll('script,iframe,object,embed').length,
			unsafeAttributes: [...unsafeDocument.querySelectorAll('*')].flatMap(node => [...node.attributes]).filter(attribute => /^on/i.test(attribute.name) || /javascript:/i.test(attribute.value)).length,
			codePreserved: new DOMParser().parseFromString(code, 'text/html').querySelector('pre')?.textContent.includes('first\n  indented')
		};
	});
	assert.deepEqual(result.headers, ['Day', 'Gathering']);
	assert.deepEqual(result.cells, ['Monday', 'Open studio']);
	assert.equal(result.chatApart, true, 'chat and wiki each draw a table their own way, also from the cache');
	assert.equal(result.chatKept, true, 'an encrypted room draws the same table');
	assert.ok(result.keptPictures.includes('/$a$.gif'), `a picture of this server stays: ${result.keptPictures}`);
	assert.deepEqual(result.keptElsewhere, [], 'and no formula takes one to another host');
	assert.equal(result.keptFormula, true, 'a formula stays one in kept content');
	assert.equal(result.unsafeTags, 0, 'unsafe elements remain removed');
	assert.equal(result.unsafeAttributes, 0, 'event handlers and unsafe URLs remain removed');
	assert.equal(result.codePreserved, true, 'code whitespace remains intact');
	console.log('PASS: Wiki tables retain headings/cells, chat draws its own, unsafe markup remains removed, code whitespace is preserved.');
} finally {
	await context.close();
	await browser.close();
	await vite?.close();
}
