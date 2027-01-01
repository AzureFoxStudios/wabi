// Slides and documents in every language, on a desk and as narrow as a phone: the editor with its settings, a slide
// arranged by hand, the menus, showing it to others and showing them a new version, slides made from a text, presenting
// on this screen, a refused file, one the server has to convert, and a document.
// No sentence is missing, none stays English, and nothing is wider than the screen.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const LANGUAGES = ['en', 'es', 'th'];
const files = Object.fromEntries(LANGUAGES.map((code) => [code, JSON.parse(readFileSync(new URL(`../src/lib/i18n/locales/${code}.json`, import.meta.url), 'utf8'))]));
const say = (language, key, values = {}) => Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), key.split('.').reduce((at, part) => at[part], files[language]));
const s = (language, key, values) => say(language, `office.slides.${key}`, values);
const SIZES = [['', { width: 1280, height: 900 }], ['-narrow', { width: 390, height: 844 }]];
// Names people gave, and words that are the same everywhere.
const SAME = /Garden plan|Beds|Water|Tomatoes|Every evening|anna|Wabi|PowerPoint|LibreOffice|\.wabi\.json|\.(json|pptx|docx|md|txt)|PDF|PNG|JPEG|WebP|Ctrl|Shift|Alt|Enter|Tab|Esc|Delete/g;
/** English words a person would notice in a text that should be in another language. */
const english = (text) => text.replace(SAME, '').match(/\b(the|this|with|your|slides?|image|text|title|layout|notes?|audience|add|replace|choose|move|remove|align|arrange|deck|screen|table|chart|line|write|read|words|edited|contents|untitled|nothing|private|cancel|copy|new|and|present|documents|dismiss|close)\b/gi) ?? [];
const errors = [];
try {
	const owner = await app.api.register('owner'), anna = await app.api.register('anna');
	await app.api('/server-center/reception/complete', { token: anna.token });
	await app.api('/workspace/capabilities', { token: owner.token, method: 'PUT', body: { sheets: true, present: true } });
	const page = await app.tab(await app.device(), anna);
	page.on('pageerror', (error) => errors.push(error.message));
	await page.evaluate(async () => { await (await import('/src/lib/workspaces/addonState.ts')).setWorkspaceAddonEnabled('present', true); });
	const deck = await page.evaluate(async () => {
		const [{ captureScope }, { createArtifact }, { initialize, addSlide }] = await Promise.all([import('/src/lib/workspaces/bridge.ts'), import('/src/lib/workspaces/session.ts'), import('/src/lib/workspaces/present/model.ts')]);
		const file = await createArtifact(await captureScope(), 'present', 'Garden plan', (doc) => { const data = doc.getMap('data'); initialize(data, 'Garden plan', 'Tomatoes'); addSlide(data, { title: 'Beds', body: 'Tomatoes' }); addSlide(data, { title: 'Water', body: 'Every evening' }); });
		const { id } = file; await file.close(); return id;
	});
	const go = (target) => page.evaluate(async (target) => { (await import('/src/lib/workspaces/bridge.ts')).openWorkspace(...target); }, target);

	/** What stands there, and what a screen reader says: all of it in this language, and none of it beyond the edge. */
	const looks = async (what, where, language, size) => {
		const text = await where.evaluate((node) => [node.innerText, ...[node, ...node.querySelectorAll('*')].filter((one) => one.checkVisibility()).flatMap((one) => ['aria-label', 'placeholder', 'title'].map((name) => one.getAttribute(name) ?? ''))].join('\n'));
		assert.doesNotMatch(text, /office\.\w|audience_ws\.|\{\w+/, `${what} ${language}: every word is there`);
		if (language !== 'en') assert.deepEqual(english(text), [], `${what} ${language}: ${text}`);
		const over = await where.evaluate((node) => Math.max(node.scrollWidth - node.clientWidth, Math.ceil(node.getBoundingClientRect().right - innerWidth)));
		assert(over <= 1, `${what} ${language}${size} is ${over}px too wide`);
		await page.waitForTimeout(300);
		await app.picture(page, `${what}-${language}${size}`);
	};
	const each = async (look) => {
		for (const language of LANGUAGES) {
			await app.setLanguage(page, language);
			for (const [size, viewport] of SIZES) { await app.resize(page, viewport); await look(language, size); }
		}
		await app.setLanguage(page, 'en'); await page.setViewportSize(SIZES[0][1]);
	};
	const editor = page.locator('.wabi-workspace').first(), menu = page.getByRole('menu').last(), dialog = page.getByRole('dialog').last();
	const press = (language, key) => page.getByRole('button', { name: s(language, key), exact: true }).first().click();

	// ---- Thai letters keep their marks: nothing of a slide's text is cut off ----
	const thai = await page.evaluate(async () => {
		const [{ captureScope }, { createArtifact }, { initialize }] = await Promise.all([import('/src/lib/workspaces/bridge.ts'), import('/src/lib/workspaces/session.ts'), import('/src/lib/workspaces/present/model.ts')]);
		const file = await createArtifact(await captureScope(), 'present', 'ชื่อ', (doc) => initialize(doc.getMap('data'), 'ที่นี่ชื่ออะไรดี', 'ปู่ชื่ออะไร ที่นี่มีผู้ใหญ่กี่คน'));
		const { id } = file; await file.close(); return id;
	});
	await go(['present', { id: thai }]);
	const slide = page.locator('.present-board .audience-slide').first(), cut = [];
	const whole = async (what) => {
		await page.evaluate(() => document.fonts.ready); await page.mouse.move(2, 2); await page.waitForTimeout(400);
		const shown = await slide.screenshot({ animations: 'disabled' });
		await slide.evaluate((node) => { for (const box of node.querySelectorAll('.slide-text, .object')) box.style.overflow = 'visible'; });
		const all = await slide.screenshot({ animations: 'disabled' });
		await slide.evaluate((node) => { for (const box of node.querySelectorAll('.slide-text, .object')) box.style.overflow = ''; });
		if (!shown.equals(all)) cut.push(what);
	};
	await slide.waitFor();
	for (const layout of ['title', 'text', 'split', 'image', 'quote']) {
		await page.getByLabel(s('en', 'slide_layout'), { exact: true }).selectOption(layout);
		await whole(layout); await app.picture(page, `thai-marks-${layout}`);
	}
	// A caption with more than fits begins on the slide, not above it.
	await page.getByLabel(s('en', 'slide_layout'), { exact: true }).selectOption('image');
	const words = page.getByLabel(s('en', 'slide_text'), { exact: true }), before = await words.inputValue();
	await words.fill(Array.from({ length: 40 }, (_, i) => `Line ${i}`).join('\n'));
	const tall = await slide.evaluate((node) => node.querySelector('.slide-text').getBoundingClientRect().height / node.getBoundingClientRect().height);
	assert(tall <= 1.001, `a long caption is ${tall} slides high`);
	await words.fill(before);
	await page.getByLabel(s('en', 'slide_layout'), { exact: true }).selectOption('title');
	await press('en', 'preset_use'); await page.locator('.designer-stage .scene').waitFor();
	await whole('by hand'); await app.picture(page, 'thai-marks-by-hand');
	assert.deepEqual(cut, [], 'the slide cuts off the marks above Thai letters');
	console.log('- Thai letters with all their marks');

	// ---- The editor ----
	await go(['present', { id: deck }]);
	await page.locator('.present-film').waitFor();
	await each((language, size) => looks('slides-editor', editor, language, size));
	console.log('- the editor and its settings');
	await each(async (language, size) => {
		if (!size) { await press(language, 'ways'); await menu.waitFor(); await looks('slides-ways', menu, language, size); await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' }); }
		await page.locator('.present-film [data-slide]').nth(1).click({ button: 'right' }); await menu.waitFor();
		await looks('slides-menu', menu, language, size);
		await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' });
		await page.getByRole('button', { name: say(language, 'office.frame.tool_options', { tool: say(language, 'places.present') }), exact: true }).click(); await menu.waitFor();
		await looks('slides-options', menu, language, size);
		await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' });
	});
	console.log('- the menus');

	// ---- To others, and a new version for them ----
	await press('en', 'ways'); await page.getByRole('menuitem', { name: /^Present to a channel/ }).click(); await dialog.waitFor();
	await each((language, size) => looks('slides-start', dialog, language, size));
	await dialog.getByRole('button', { name: say('en', 'office.present.start'), exact: true }).click();
	await page.locator('.room').waitFor();
	await go(['present', { id: deck }]);
	await page.locator('.present-live').waitFor();
	await each((language, size) => looks('slides-shown', editor, language, size));
	await press('en', 'room_update'); await dialog.getByText(s('en', 'update_title'), { exact: true }).waitFor();
	await each((language, size) => looks('slides-new-version', dialog, language, size));
	await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });
	console.log('- showing it to others, and a new version for them');

	// ---- A slide arranged by hand ----
	await page.getByLabel(s('en', 'preset'), { exact: true }).selectOption('comparison');
	await press('en', 'preset_use');
	await page.locator('.designer-stage .scene').waitFor();
	assert.match(await page.locator('.designer-stage .scene').innerText(), new RegExp(s('en', 'seed_right')));
	await each((language, size) => looks('slides-by-hand', editor, language, size));
	for (const kind of ['chart', 'table', 'image']) {
		await press('en', `add_${kind}`);
		await each((language, size) => looks(`slides-${kind}`, editor, language, size));
	}
	await each(async (language, size) => {
		await press(language, 'arrange'); await menu.waitFor();
		await looks('slides-arrange', menu, language, size);
		await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' });
	});
	await page.locator('.designer-stage .object-handle').first().focus();
	await page.keyboard.press('Control+a');
	await each((language, size) => looks('slides-many', editor, language, size));
	console.log('- a slide arranged by hand: text, chart, table, image, and all of them at once');

	// ---- On this screen ----
	for (const language of LANGUAGES) {
		await app.setLanguage(page, language);
		await press(language, 'ways'); await menu.waitFor(); await menu.getByRole('menuitem').first().click();
		await page.locator('.present-show__stage').waitFor();
		await press(language, 'notes');
		for (const [size, viewport] of SIZES) { await app.resize(page, viewport); await looks('slides-show', editor, language, size); }
		await page.setViewportSize(SIZES[0][1]);
		await page.locator('.present-transport__end').click();
		await page.locator('.present-film').waitFor();
	}
	await app.setLanguage(page, 'en');
	console.log('- presenting on this screen');

	// ---- Slides made from a text ----
	await go(['present', { source: { sourceKey: 'check:plan', title: 'Garden plan', content: '# Beds\nTomatoes\n\n# Water\nEvery evening', format: 'markdown' } }]);
	await dialog.waitFor();
	await each((language, size) => looks('slides-new', dialog, language, size));
	await dialog.getByRole('button', { name: 'Cancel', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
	console.log('- slides made from a text');

	// ---- A file it can't open: the reason, in this language ----
	await page.getByRole('button', { name: 'Present library', exact: true }).click(); await page.locator('.workspace-library').waitFor();
	await each(async (language, size) => {
		await page.locator('.workspace-library input[type=file]').first().setInputFiles({ name: 'old.pptx', mimeType: 'application/octet-stream', buffer: Buffer.from('not a zip at all') });
		await page.locator('.workspace-notice, .w-notice').getByText(s(language, 'no_powerpoint'), { exact: true }).waitFor();
		if (!size) assert.equal(await page.locator('.stage-a__name').innerText(), say(language, 'places.present'), 'the name above the page');
		await looks('slides-refused', page.locator('.w-notice').first(), language, size);
	});
	console.log('- a file it cannot open');

	// ---- One the server has to convert ----
	const convert = async (what) => {
		await page.locator('.workspace-library input[type=file]').first().setInputFiles({ name: 'plan.odp', mimeType: 'application/octet-stream', buffer: Buffer.from('slides') });
		await dialog.waitFor(); await page.locator('.present-dialog .w-loadline').waitFor({ state: 'detached' }).catch(() => {});
		await each((language, size) => looks(what, dialog, language, size));
	};
	await convert('slides-no-converter');
	await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });
	await page.route('**/workspace/conversion', (route) => route.request().method() === 'GET' ? route.fulfill({ json: { configured: true, maxBytes: 1_000_000 } }) : route.fulfill({ status: 429, json: { error: 'An Office conversion is already running.' } }));
	await convert('slides-converter');
	await dialog.getByRole('button', { name: s('en', 'convert_go'), exact: true }).click();
	await dialog.getByText(s('en', 'convert_full'), { exact: true }).waitFor();
	await page.keyboard.press('Escape'); await page.getByRole('dialog').waitFor({ state: 'hidden' });
	console.log('- a file the server has to convert');

	// ---- A document ----
	const text = await page.evaluate(async () => {
		const [{ captureScope }, { createArtifact }] = await Promise.all([import('/src/lib/workspaces/bridge.ts'), import('/src/lib/workspaces/session.ts')]);
		const file = await createArtifact(await captureScope(), 'document', 'Garden plan', (doc) => doc.getText('body').insert(0, '# Beds\nTomatoes\n\n## Water\nEvery evening'), 'markdown');
		const { id } = file; await file.close(); return id;
	});
	await go(['documents', { id: text }]);
	await page.locator('.document-sheet').waitFor();
	await each((language, size) => looks('document', page.locator('.document-page'), language, size));
	console.log('- a document');

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('slides in every language: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
