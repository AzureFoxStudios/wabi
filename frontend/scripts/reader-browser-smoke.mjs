import assert from 'node:assert/strict';
import { realpath, mkdtemp, mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import JSZip from 'jszip';

// Uses the production Reader, parser, preferences, library, code helpers and CSS.
// Only surrounding app navigation/project context is stubbed; this test never contacts a Wabi server.
// Run on Linux: npx svelte-kit sync && xvfb-run -a node scripts/reader-browser-smoke.mjs
const frontend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = await mkdtemp(path.join(frontend, '.reader-smoke-'));
const artifacts = process.env.READER_ARTIFACT_DIR || path.join(tmpdir(), 'wabi-reader-artifacts');
await mkdir(artifacts, { recursive: true });
const file = (relative) => JSON.stringify(path.join(fixture, relative));
let server;
let browser;
const passed = [];
const screenshotErrors = [];
const browserErrors = [];

try {
	// Copy production bytes into an isolated TypeScript project. Otherwise the
	// fixture inherits Kit's generated tsconfig, which needs a full app sync.
	for (const relative of [
		'src/lib/components/ReaderTabImpl.svelte', 'src/lib/components/ReaderImportSheet.svelte',
		'src/lib/loadLater.ts', 'src/lib/failedScreenLoad.ts',
		'src/lib/components/ReaderImageAnnotator.svelte', 'src/lib/components/ReaderDrawnPage.svelte', 'src/lib/readerEpub.ts', 'src/lib/bookFile.ts', 'src/lib/readerPdf.ts', 'src/lib/ask.ts', 'src/lib/components/AskDialog.svelte', 'src/lib/components/BaseModal.svelte', 'src/lib/components/ui/Icon.svelte', 'src/lib/components/ui/Notice.svelte', 'src/lib/components/ui/Segmented.svelte', 'src/lib/components/ui/icons.ts', 'src/lib/actions/modalFocus.ts', 'src/lib/actions/portal.ts', 'src/lib/readerDocumentScope.ts',
		'src/lib/components/ReaderIcon.svelte', 'src/lib/components/readerTabHelpers.ts',
		'src/lib/components/readerDocumentTools.ts', 'src/lib/components/readerCode.css',
		'src/lib/readerWorkspace.ts', 'src/lib/historyRuns.ts', 'src/lib/readerLibrary.ts', 'src/lib/listOfAllWindows.ts', 'src/lib/readerCode.ts',
		'src/lib/prism.ts', 'src/lib/prismGrammars.ts', 'src/lib/codeColors.ts', 'src/lib/putIntoHtml.ts', 'src/lib/privacy/remoteMedia.ts', 'src/styles/components/reader-tab.css', 'src/styles/components/reader-post.css',
		'src/lib/readerKept.ts', 'src/lib/posts/postParts.ts', 'src/lib/posts/postHtml.ts', 'src/lib/components/message/longMessagePreview.ts', 'src/lib/components/message/spoilerClick.ts', 'src/lib/copiedText.ts', 'src/lib/messageTables.ts', 'src/lib/messageQuote.ts', 'src/lib/hiddenWords.ts', 'src/lib/e2eeEnvelope.ts', 'src/lib/flow/fences.ts', 'src/lib/polls/block.ts',
		// The Reader says its words through the catalog, so the fixture carries the real i18n module.
		'src/lib/i18n/index.ts', 'src/lib/i18n/packs.ts', 'src/lib/i18n/door/en.ts', 'src/lib/i18n/door/es.ts', 'src/lib/i18n/door/th.ts', 'src/lib/i18n/light/en.ts', 'src/lib/i18n/light/es.ts', 'src/lib/i18n/light/th.ts', 'src/lib/withRetries.ts', 'src/lib/i18n/app/en.ts', 'src/lib/i18n/app/es.ts', 'src/lib/i18n/app/th.ts', 'src/lib/i18n/later/en.ts', 'src/lib/i18n/later/es.ts', 'src/lib/i18n/later/th.ts', 'src/lib/i18n/locales/en.json', 'src/lib/i18n/locales/es.json', 'src/lib/i18n/locales/th.json'
	]) {
		await mkdir(path.dirname(path.join(fixture, relative)), { recursive: true });
		await copyFile(path.join(frontend, relative), path.join(fixture, relative));
	}
	await writeFile(path.join(fixture, 'tsconfig.json'), JSON.stringify({ compilerOptions: {
		target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', skipLibCheck: true
	} }));
	await writeFile(path.join(fixture, 'environment.js'), 'export const browser = true; export const dev = true; export const building = false;');
	await writeFile(path.join(fixture, 'serverUrl.js'), `import { writable } from 'svelte/store'; export const activeServerUrl = writable(''); export const getServerUrl = () => location.origin;`);
	await writeFile(path.join(fixture, 'uploadLinkStore.js'), 'export const shownUrl = (url) => url; export const signUploadUrl = (url) => url; export const signedUploadUrl = async (url) => url; export const replacementUrl = async () => null;');
	await writeFile(path.join(fixture, 'authSession.js'), 'export const getAuthToken = () => null; export const getGuestSessionId = () => null; export const getStoredDbUserId = () => null; export const onAuthSessionCleared = () => () => {};');
	await writeFile(path.join(fixture, 'tabQueue.js'), 'export const mobileTabQueue = { openAddonTab() {} };');
	await writeFile(path.join(fixture, 'channelStore.js'), `import { writable } from 'svelte/store'; export const currentChannel = writable('general'); export const channels = writable([]);`);
	await writeFile(path.join(fixture, 'loreWorkspace.js'), 'export const openLoreSurface = () => {};');
	// Flow maps have checks of their own (flow-cards-browser-smoke), and nothing here comes from an encrypted room.
	await writeFile(path.join(fixture, 'flowShow.js'), 'export const flowMaps = () => ({});');
	await writeFile(path.join(fixture, 'pollShow.js'), 'export const pollCards = () => ({ update() {}, destroy() {} });');
	await writeFile(path.join(fixture, 'readerDocuments.js'), 'export const keptOf = () => null;');
	await writeFile(path.join(fixture, 'contentEgress.js'), `export const forwardHint = () => '';`);
	await writeFile(path.join(fixture, 'dmE2eeState.js'), `import { writable } from 'svelte/store'; export const e2eeStatusRevision = writable(0); export const roomContentKeepReason = () => null; export const refreshE2eeStatus = async () => ({});`);
	await writeFile(path.join(fixture, 'messageLinks.js'), 'export const openMessage = (room, message) => { window.readerWentTo = [room, message]; };');
	// The menus have a check of their own: right-click-browser-smoke.mjs.
	await writeFile(path.join(fixture, 'thing.js'), 'export const thing = () => ({ update() {}, destroy() {} }); export const pictureThing = () => null; export const openedThing = (thing) => thing; export default () => {};');
	await writeFile(path.join(fixture, 'main.js'), `
		import { mount } from 'svelte';
		import { get } from 'svelte/store';
		import Reader from ${file('src/lib/components/ReaderTabImpl.svelte')};
		import ${file('src/styles/components/reader-tab.css')};import ${file('src/styles/components/reader-post.css')};
		import { initI18n } from ${file('src/lib/i18n/index.ts')};
		import { readerSelection, readerPreferences, updateReaderPreferences } from ${file('src/lib/readerWorkspace.ts')};
		import { readerLibrary } from ${file('src/lib/readerLibrary.ts')};
		import { highlightReaderSearch, clearReaderSearch } from ${file('src/lib/components/readerDocumentTools.ts')};
		initI18n();
		updateReaderPreferences({ theme: 'paper', fontSize: 20 });
		mount(Reader, { target: document.getElementById('app') });
		window.readerTest = {
			state() { const doc = get(readerSelection); return { key: doc?.docKey, record: doc ? get(readerLibrary)[doc.docKey] : null }; },
			highlightReaderSearch, clearReaderSearch
		};
	`);
	await writeFile(path.join(fixture, 'index.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
		html,body,#app{height:100%;width:100%;margin:0} body{background:#132223;font-family:system-ui}
		:root{--text-secondary:#f4eccf;--surface-base:#e7e1d2;--text-warning:#ffcc44;--font-sans:system-ui}
		/* Deliberately hostile chat styling must not affect the document. */
		.markdown-content{max-height:300px;overflow:hidden;font-size:12px;color:#dedccc}
	</style></head><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>`);
	server = await createServer({
		configFile: false, root: fixture,
		plugins: [svelte({ configFile: false })],
		resolve: { dedupe: ['svelte'], alias: [
			{ find: '$app/environment', replacement: path.join(fixture, 'environment.js') },
			{ find: '$lib/serverUrl', replacement: path.join(fixture, 'serverUrl.js') },
			{ find: '$lib/fileLinks/uploadLinkStore', replacement: path.join(fixture, 'uploadLinkStore.js') },
			{ find: '$lib/authSession', replacement: path.join(fixture, 'authSession.js') },
			{ find: '$lib/mobileTabQueue', replacement: path.join(fixture, 'tabQueue.js') },
			{ find: '$lib/channelStore', replacement: path.join(fixture, 'channelStore.js') },
			{ find: '$lib/loreWorkspace', replacement: path.join(fixture, 'loreWorkspace.js') },
			{ find: '$lib/messageLinks', replacement: path.join(fixture, 'messageLinks.js') },
			{ find: '$lib/context-menu/thing', replacement: path.join(fixture, 'thing.js') },
			{ find: '$lib/context-menu/pictureThing', replacement: path.join(fixture, 'thing.js') },
			{ find: '$lib/flow/show', replacement: path.join(fixture, 'flowShow.js') },
			{ find: '$lib/polls/show', replacement: path.join(fixture, 'pollShow.js') },
			{ find: '$lib/readerDocuments', replacement: path.join(fixture, 'readerDocuments.js') },
			{ find: '$lib/privacy/contentEgress', replacement: path.join(fixture, 'contentEgress.js') },
			{ find: '$lib/dm/dmE2eeState', replacement: path.join(fixture, 'dmE2eeState.js') },
			{ find: '$lib/context-menu/openThing', replacement: path.join(fixture, 'thing.js') },
			{ find: '$lib/context-menu/ThingDots.svelte', replacement: path.join(fixture, 'thing.js') },
			{ find: '$lib', replacement: path.join(fixture, 'src/lib') }
		] },
		// Its own cache, and every package found before the page loads: Vite otherwise reloads a page
		// for a late one, and a neighbouring check could be rebuilding the shared cache.
		cacheDir: path.join(fixture, '.vite'),
		optimizeDeps: { exclude: ['pdfjs-dist'], entries: ['main.js', 'src/**/*.{ts,svelte}'], rolldownOptions: { tsconfig: false } },
		server: { host: '127.0.0.1', port: 0, fs: { allow: [frontend, await realpath(path.join(frontend, 'node_modules'))] } },
		logLevel: 'warn'
	});
	await server.listen();
	const origin = server.resolvedUrls.local[0];
	// Headful under Xvfb avoids the repository's documented headless Skia crash.
	browser = await chromium.launch({ headless: false, executablePath: process.env.READER_CHROMIUM_PATH, args: ['--no-sandbox'] });
	const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light', reducedMotion: 'reduce' });
	await context.route('**/*', (route) => new URL(route.request().url()).origin === new URL(origin).origin ? route.continue() : route.abort());
	const page = await context.newPage();
	page.on('console', (message) => { if (message.type() === 'warning') console.log(message.text()); });
	page.on('pageerror', (error) => browserErrors.push(error.message));
	// A capture failure must not prevent functional assertions from running.
	// It is still a failed check at the end, with partial results preserved.
	const capture = async (name) => {
		let failure;
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				await page.bringToFront();
				await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
				await page.screenshot({ path: path.join(artifacts, name), animations: 'disabled', timeout: 15000 });
				return;
			} catch (error) {
				failure = String(error?.message || error);
				await page.waitForTimeout(250);
			}
		}
		screenshotErrors.push({ file: name, error: failure });
		console.warn(`Screenshot failed: ${name}: ${failure}`);
	};
	await page.goto(origin);
	await page.waitForFunction(() => !!window.readerTest);
	await page.locator('.reader-home h1').waitFor();
	await capture('01-reader-home.png');
	passed.push('real component mounts with functional empty state');

	const paragraph = 'The path through the valley opened into a broad stretch of morning light. A reader should be able to stay here for a while, following a thought without fighting the page. Comfortable lines, clear paragraphs, and a steady place to return are more useful than a crowded toolbar.';
	const book = '# A Place to Read\n\nA quiet **turning** point begins this book.\n\n    const unlabeled = true;\n\n```js\nconst answer = 42;\n```\n\n' +
		Array.from({ length: 80 }, (_, chapter) => `## Chapter ${chapter + 1}\n\n` + Array.from({ length: 24 }, (_, index) => `Passage ${chapter + 1}.${index + 1}. ${paragraph}`).join('\n\n')).join('\n\n') +
		'\n\n## Final chapter\n\nAnother quiet **turning** point.\n\nEND OF LONG-FORM FIXTURE.\n\n<script>window.readerXss = true</script>';
	const openBook = async () => {
		await page.locator('.reader-hidden-input').first().setInputFiles({ name: 'long-book.md', mimeType: 'text/markdown', buffer: Buffer.from(book) });
		await page.locator('.reader-document-body h1').waitFor();
		await page.waitForTimeout(500);
	};
	await openBook();
	const initial = await page.evaluate(() => {
		const view = document.querySelector('.reader-viewport');
		const prose = document.querySelector('.reader-prose');
		return { height: view.clientHeight, extent: view.scrollHeight, color: getComputedStyle(prose).color, font: getComputedStyle(prose).fontSize, lineHeight: getComputedStyle(prose).lineHeight, clipped: getComputedStyle(prose).maxHeight, xss: window.readerXss };
	});
	assert.ok(initial.height > 600, 'reader must fill the available height');
	assert.ok(initial.extent > initial.height * 20, 'long document must not be clipped to a card');
	assert.equal(initial.color, 'rgb(37, 43, 41)');
	assert.equal(initial.font, '20px');
	assert.ok(parseFloat(initial.lineHeight) >= 30);
	assert.equal(initial.clipped, 'none');
	assert.equal(initial.xss, undefined);
	assert.equal(await page.locator('.reader-document-body script').count(), 0);
	assert.equal(await page.locator('.reader-outline-item').count(), 82);
	assert.equal(await page.locator('.reader-code-block').count(), 2);
	assert.equal(await page.locator('.reader-code-block').nth(0).getAttribute('data-reader-code'), 'plain');
	assert.equal(await page.locator('.reader-code-block').nth(1).getAttribute('data-reader-code'), 'javascript');
	await page.locator('.reader-code-block').nth(1).locator('.token.keyword').first().waitFor(); // fenced JavaScript gets its colors
	await page.getByRole('button', { name: 'Code', exact: true }).click();
	assert.equal(await page.locator('.reader-code-nav-item').count(), 2);
	assert.match(await page.locator('.reader-code-nav-item').nth(1).innerText(), /JavaScript/);
	await page.getByRole('button', { name: 'Contents', exact: true }).click();
	await capture('02-long-form-reading.png');
	passed.push('100k+ word document: full-height scrolling, isolated contrast, true contents, sanitized HTML and correctly ordered highlighted code');

	await page.locator('.reader-viewport').focus();
	await page.keyboard.press('Control+f');
	await page.getByRole('textbox', { name: 'Find text' }).fill('quiet turning point');
	await page.waitForFunction(() => document.querySelectorAll('mark[data-reader-search]').length >= 6);
	assert.equal(await page.locator('.reader-focused').count(), 0, 'Ctrl+F must not trigger focus mode');
	assert.match(await page.locator('.reader-search-count').innerText(), /1 \/ 2/);
	await page.getByRole('button', { name: 'Next match', exact: true }).click();
	assert.match(await page.locator('.reader-search-count').innerText(), /2 \/ 2/);
	await page.getByRole('button', { name: 'Close search', exact: true }).click();
	await page.waitForTimeout(200);
	assert.equal(await page.locator('mark[data-reader-search]').count(), 0);
	passed.push('literal search crosses inline emphasis, next match works, Ctrl+F is scoped correctly');

	const seek = async (percent) => {
		await page.getByRole('slider', { name: 'Reading position' }).evaluate((input, value) => { input.value = String(value); input.dispatchEvent(new Event('input', { bubbles: true })); }, percent);
		await page.waitForTimeout(350);
	};
	await seek(42);
	await page.getByRole('button', { name: 'Bookmark this place', exact: true }).click();
	await page.getByRole('button', { name: 'Notes', exact: true }).click();
	await page.getByRole('textbox', { name: 'Note for this passage' }).fill('A saved thought tied to this passage.');
	await page.getByRole('button', { name: 'Save note', exact: true }).click();
	const saved = await page.evaluate(() => window.readerTest.state());
	assert.equal(saved.record.bookmarks.length, 1);
	assert.equal(saved.record.notes.length, 1);
	await page.reload();
	await page.waitForFunction(() => !!window.readerTest);
	await openBook();
	const restored = await page.evaluate(() => window.readerTest.state());
	assert.equal(restored.record.bookmarks.length, 1);
	assert.equal(restored.record.notes.length, 1);
	assert.ok(Math.abs(restored.record.anchor.block - saved.record.anchor.block) <= 1, 'reopening must restore the same passage');
	passed.push('bookmarks, notes and block-anchored position survive reload and reopening');

	await page.getByRole('button', { name: 'Switch to paged reading', exact: true }).click();
	await page.waitForTimeout(400);
	const paged = await page.evaluate(() => {
		const el = document.querySelector('.reader-viewport');
		return { width: el.clientWidth, extent: el.scrollWidth, height: el.clientHeight, scrollHeight: el.scrollHeight, left: el.scrollLeft };
	});
	assert.ok(paged.extent > paged.width * 20, 'paged mode must actually reflow into horizontal columns');
	assert.ok(paged.scrollHeight <= paged.height + 2, 'pages must not hide vertically overflowing text');
	await page.getByRole('button', { name: 'Next page', exact: true }).click();
	await page.waitForTimeout(100);
	const nextLeft = await page.locator('.reader-viewport').evaluate((el) => el.scrollLeft);
	assert.ok(Math.abs(nextLeft - paged.left - paged.width) < 3, 'next page must move by exactly one viewport');
	await seek(100);
	const endVisible = await page.locator('.reader-document-body p').filter({ hasText: 'END OF LONG-FORM FIXTURE.' }).evaluate((el) => {
		const view = document.querySelector('.reader-viewport').getBoundingClientRect();
		return [...el.getClientRects()].some((rect) => rect.right > view.left && rect.left < view.right && rect.top >= view.top && rect.bottom <= view.bottom + 2);
	});
	assert.ok(endVisible, 'the last paragraph must remain reachable in paged mode');
	await seek(0);
	await capture('03-paged-reading.png');
	passed.push('real paginated columns, exact page navigation and reachable final paragraph');

	await page.getByRole('button', { name: 'Switch to continuous scrolling', exact: true }).click();
	await seek(42);
	const beforeFont = await page.evaluate(() => window.readerTest.state().record.anchor.block);
	await page.getByRole('button', { name: 'Reading settings', exact: true }).click();
	await page.getByRole('slider', { name: 'Text size', exact: true }).evaluate((input) => { input.value = '24'; input.dispatchEvent(new Event('input', { bubbles: true })); });
	await page.getByRole('button', { name: 'Close reading settings', exact: true }).click();
	await page.waitForTimeout(400);
	const afterFont = await page.evaluate(() => window.readerTest.state().record.anchor.block);
	assert.ok(Math.abs(afterFont - beforeFont) <= 1, 'font changes must preserve the passage');
	await page.getByRole('button', { name: 'Enter focus mode', exact: true }).click();
	assert.equal(await page.locator('.reader-focused').count(), 1);
	await page.keyboard.press('Escape');
	assert.equal(await page.locator('.reader-focused').count(), 0);
	passed.push('font changes preserve the anchor; focus mode enters and exits by keyboard');

	const source = 'export function greet(name: string) {\n\treturn `Hello ${name}`;\n}\n\nconsole.log(greet("Wabi"));\n';
	await page.locator('.reader-hidden-input').first().setInputFiles({ name: 'reader-sample.ts', mimeType: 'text/typescript', buffer: Buffer.from(source) });
	await page.locator('.reader-code-document').waitFor();
	await page.waitForTimeout(300);
	assert.equal(await page.locator('.reader-code-block').getAttribute('data-reader-code'), 'typescript');
	await page.locator('.reader-code-block .token.keyword').first().waitFor(); // so does a source file
	assert.equal(await page.getByRole('button', { name: 'Switch to paged reading', exact: true }).count(), 0, 'source files must stay in continuous scroll');
	assert.equal(await page.locator('.reader-code-nav-item').count(), 1);
	assert.equal(await page.getByRole('button', { name: 'Open project workspace', exact: true }).count(), 0, 'project handoff must not appear without project context');
	passed.push('source files open as read-only highlighted code with code navigation and continuous scrolling');

	if (await page.getByRole('button', { name: 'Close document sidebar', exact: true }).count()) await page.getByRole('button', { name: 'Close document sidebar', exact: true }).click();
	for (const width of [390, 320]) {
		await page.setViewportSize({ width, height: 844 });
		await page.waitForTimeout(250);
		const overflow = await page.evaluate(() => {
			const bounds = document.querySelector('.reader-shell').getBoundingClientRect();
			return [...document.querySelectorAll('.reader-toolbar button')].some((el) => el.getBoundingClientRect().right > bounds.right + 1);
		});
		assert.equal(overflow, false, `toolbar controls must fit a ${width}px-wide dock`);
	}
	await seek(0);
	await capture('04-mobile-reading.png');
	passed.push('mobile and narrow-dock controls remain visible at 390px and 320px');

	await page.setViewportSize({ width: 1440, height: 960 });
	const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
	await page.locator('.reader-hidden-input[multiple]').setInputFiles([
		{ name: 'page-01.png', mimeType: 'image/png', buffer: png },
		{ name: 'page-02.png', mimeType: 'image/png', buffer: png }
	]);
	await page.locator('.reader-image-page').first().waitFor();
	assert.equal(await page.locator('.reader-image-page').count(), 2);
	await page.getByRole('button', { name: 'Next page', exact: true }).click();
	await page.waitForTimeout(250);
	assert.match(await page.locator('.reader-pagination').innerText(), /Image 2 of 2/);
	await page.getByRole('button', { name: 'Open image 2: page-02.png', exact: true }).click();
	await page.getByRole('dialog', { name: 'Image viewer', exact: true }).waitFor();
	await page.keyboard.press('Escape');
	assert.equal(await page.getByRole('dialog', { name: 'Image viewer', exact: true }).count(), 0);
	passed.push('multiple image import retains its FileList, page navigation and native-dialog Escape work');

	await page.setViewportSize({ width: 1440, height: 960 });
	const pick = (name, buffer) => page.locator('.reader-hidden-input').first().setInputFiles({ name, mimeType: 'application/octet-stream', buffer });
	const epub = async (extra = {}) => {
		const zip = new JSZip();
		const files = {
			mimetype: 'application/epub+zip',
			'META-INF/container.xml': '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>',
			'OEBPS/book.opf': `<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>The Garden</dc:title><dc:creator>A. Gardener</dc:creator></metadata><manifest>
				<item id="two" href="Text/two%20b.xhtml" media-type="application/xhtml+xml"/><item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>`,
			'OEBPS/Text/one.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body onload="window.bookRan = 1"><h1 id="top">Spring</h1><p/><p>First words.</p><p><a href="two%20b.xhtml#well">to the well</a></p>
				<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="../Images/cover.png"/></svg><script>window.bookRan = 1</script></body></html>`,
			// Not correct XML, as in many real books.
			'OEBPS/Text/two b.xhtml': `<html><body><h1 id="top">Summer</h1>${'<p>The sun is high.</p>'.repeat(60)}<h2 id="well">The well</h2><p>Deep water<br>and stones.<p><img src="../Images/gone.png" alt="a lost picture"><img src="https://elsewhere.example/spy.png" alt="spy"></body></html>`,
			'OEBPS/Images/cover.png': png, ...extra
		};
		for (const [name, content] of Object.entries(files)) zip.file(name, content);
		return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
	};
	const asked = [];
	page.on('request', (request) => asked.push(request.url()));
	await pick('garden.epub', await epub());
	await page.locator('.reader-document-body h1', { hasText: 'Summer' }).waitFor();
	assert.deepEqual(await page.locator('.reader-document-body :is(h1,h2)').allInnerTexts(), ['Spring', 'Summer', 'The well']);
	assert.match(await page.locator('.reader-filename').textContent(), /The Garden · A\. Gardener/);
	assert.equal(await page.locator('.reader-document-body img').count(), 1);
	assert.ok(await page.locator('.reader-document-body img').evaluate((image) => image.complete && image.naturalWidth === 1), 'the picture inside the book must show');
	assert.match(await page.locator('.reader-notice').innerText(), /Pictures left out: 2/);
	assert.equal(await page.evaluate(() => window.bookRan), undefined);
	assert.equal(asked.filter((url) => url.includes('elsewhere')).length, 0);
	await page.getByRole('link', { name: 'to the well' }).click();
	await page.waitForTimeout(500);
	assert.ok(await page.locator('.reader-document-body h2').evaluate((element) => { const box = element.getBoundingClientRect(); return box.top > 0 && box.top < innerHeight; }), 'a link must lead into the other chapter');
	await capture('20-epub.png');
	passed.push('EPUB: chapters in reading order, pictures, links between chapters, nothing run or fetched');

	await pick('locked.epub', await epub({ 'META-INF/encryption.xml': '<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/></EncryptedData></encryption>' }));
	await page.locator('.reader-notice', { hasText: 'copy protection' }).waitFor();
	await pick('broken.epub', Buffer.from('not a book'));
	await page.locator('.reader-notice', { hasText: 'broken.epub could not be read' }).waitFor();
	await pick('broken.pdf', Buffer.from('not a book'));
	await page.locator('.reader-notice', { hasText: 'broken.pdf could not be read' }).waitFor();
	passed.push('protected and damaged books say so, and the open book stays');

	const pdf = (count) => {
		const objects = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Count ${count}/Kids[${Array.from({ length: count }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}]>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
		for (let i = 1; i <= count; i++) {
			const words = `1 0 0 rg 0 0 100 100 re f 0 g BT /F1 60 Tf 80 600 Td (Leaf ${i}) Tj ET`;
			objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</F1 3 0 R>>>>/Contents ${3 + i * 2} 0 R>>`, `<</Length ${words.length}>>stream\n${words}\nendstream`);
		}
		let out = '%PDF-1.4\n';
		const places = objects.map((object, i) => { const at = out.length; out += `${i + 1} 0 obj${object}endobj\n`; return at; });
		const table = out.length;
		out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${places.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size ${objects.length + 1}/Root 1 0 R/Info<</Title(Leaves)>>>>\nstartxref\n${table}\n%%EOF`;
		return Buffer.from(out);
	};
	await pick('leaves.pdf', pdf(120));
	const drawn = '.drawn-page img[src^="blob:"]';
	await page.locator(drawn).first().waitFor();
	assert.equal(await page.locator('.reader-image-page').count(), 120);
	assert.match(await page.locator('.reader-pagination').innerText(), /1 of 120/);
	const corner = (n) => page.locator('.drawn-page img').nth(n - 1).evaluate(async (image) => { await image.decode(); const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight; const context = canvas.getContext('2d'); context.drawImage(image, 0, 0); return [...context.getImageData(20, canvas.height - 20, 1, 1).data]; });
	// Until a page is drawn it shows an empty white one, and another page can be ready before the first.
	await page.waitForFunction(() => document.querySelector('.drawn-page img')?.src.startsWith('blob:'));
	const [red, green] = await corner(1);
	assert.ok(red > 230 && green < 30, `page 1 must be drawn, got ${red},${green}`);
	await capture('21-pdf.png');
	await page.getByRole('slider', { name: 'Reading position' }).evaluate((input) => { input.value = '100'; input.dispatchEvent(new Event('input', { bubbles: true })); });
	await page.waitForFunction(() => document.querySelectorAll('.drawn-page img')[119]?.src.startsWith('blob:'));
	assert.ok(await page.locator(drawn).count() < 8, 'pages far from the screen must be forgotten');
	assert.match(await page.locator('.reader-pagination').innerText(), /Page 120 of 120/);
	await capture('22-pdf-end.png');
	await pick('garden.epub', await epub());
	await page.locator('.reader-document-body h1').first().waitFor();
	await pick('leaves.pdf', pdf(120));
	await page.waitForFunction(() => document.querySelectorAll('.drawn-page img')[119]?.src.startsWith('blob:'));
	assert.match(await page.locator('.reader-pagination').innerText(), /Page 120 of 120/);
	passed.push('PDF: pages drawn when near, forgotten when far, and the place is kept');

	const sidebar = page.getByRole('button', { name: 'Toggle document sidebar', exact: true });
	if (await sidebar.getAttribute('aria-expanded') === 'false') await sidebar.click();
	await page.getByRole('button', { name: 'Bookmark this place', exact: true }).click();
	await page.getByRole('button', { name: 'Notes', exact: true }).click();
	await page.getByRole('textbox', { name: 'Note for this passage' }).fill('A thought about the last leaf.');
	await page.getByRole('button', { name: 'Save note', exact: true }).click();
	// Twice: the first start reads the device, and what it leaves out is gone for the second.
	for (let start = 0; start < 2; start += 1) {
		await page.reload();
		await page.waitForFunction(() => !!window.readerTest);
	}
	await pick('leaves.pdf', pdf(120));
	await page.locator('.reader-image-page').first().waitFor();
	const inPdf = await page.evaluate(() => window.readerTest.state().record);
	assert.deepEqual([inPdf?.notes.map((note) => note.text), inPdf?.bookmarks.length], [['A thought about the last leaf.'], 1]);
	passed.push('PDF: notes and bookmarks survive a reload and reopening');

	for (const file of (process.env.READER_EXTRA_BOOKS || '').split(':').filter(Boolean)) {
		await page.locator('.reader-hidden-input').first().setInputFiles(file);
		await page.locator(file.endsWith('.pdf') ? drawn : '.reader-document-body p').first().waitFor();
		await page.waitForFunction((title) => document.querySelector('.reader-viewport')?.getAttribute('aria-label') !== title && !document.querySelector('.drawn-page[aria-busy="true"]'), 'Leaves');
		await page.waitForTimeout(3000);
		if (file.endsWith('.pdf')) console.log('ink on page 1:', await page.locator('.drawn-page img').first().evaluate((image) => { const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight; const context = canvas.getContext('2d'); context.drawImage(image, 0, 0); return context.getImageData(0, 0, canvas.width, canvas.height).data.filter((value) => value < 90).length; }));
		await capture(`30-${path.basename(file)}.png`);
	}

	assert.deepEqual(browserErrors, [], `unexpected browser errors: ${browserErrors.join('\n')}`);
	const results = { passed, checks: passed.length, functionalChecksPassed: true, screenshotErrors };
	console.log(JSON.stringify(results, null, 2));
	await writeFile(path.join(artifacts, 'results.json'), JSON.stringify(results, null, 2));
	assert.deepEqual(screenshotErrors, [], 'Functional checks completed, but visual screenshot capture failed');
} catch (error) {
	await writeFile(path.join(artifacts, 'failure.txt'), String(error?.stack || error));
	await writeFile(path.join(artifacts, 'partial-results.json'), JSON.stringify({ passed, checks: passed.length, screenshotErrors, browserErrors }, null, 2));
	throw error;
} finally {
	await browser?.close();
	await server?.close();
	await rm(fixture, { recursive: true, force: true });
}
