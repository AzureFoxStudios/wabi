// What stands around an open spreadsheet, in every language, on a desk and as narrow as a phone: the header, the
// menu, sharing, comments, the list of shortcuts and "Discuss in chat". No sentence is missing and none stays English.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { choose, create, open } from './office-files.mjs';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const LANGUAGES = ['en', 'es', 'th'];
const files = Object.fromEntries(LANGUAGES.map((code) => [code, JSON.parse(readFileSync(new URL(`../src/lib/i18n/locales/${code}.json`, import.meta.url), 'utf8'))]));
const say = (language, key, values = {}) => Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, value), key.split('.').reduce((at, part) => at[part], files[language]));
const SIZES = [['', { width: 1280, height: 900 }], ['-narrow', { width: 390, height: 844 }]];
// Names people gave, and words that are the same everywhere.
const SAME = /Budget|anna|ben|owner|general|Wabi|\.wabi\.json|XLSX|ODS|CSV|PDF|Ctrl|Shift|Alt|Enter|Tab|Esc|Home|End|Delete|Page(Up|Down)|F\d+|https?:\S+|[A-Z]\$?\d+(:[A-Z]\d+)?/g;
/** English words a person would notice in a text that should be in another language. */
const english = (text) => text.replace(SAME, '').match(/\b(the|this|with|your|share|copy|open|only|comment|people|and|file|nobody|everyone|saved|private|cancel|cells?)\b/gi) ?? [];
const errors = [];
try {
	const owner = await app.api.register('owner');
	const anna = await app.api.register('anna'), ben = await app.api.register('ben');
	for (const person of [anna, ben]) await app.api('/server-center/reception/complete', { token: person.token });
	await app.api('/workspace/capabilities', { token: owner.token, method: 'PUT', body: { sheets: true, present: true } });
	const page = await app.tab(await app.device(), anna);
	page.on('pageerror', (error) => errors.push(error.message));
	const sheet = await create(page, 'sheets', 'Budget', { A1: 'Rent', B1: '640', A2: 'Food', B2: '215.4' });

	const looks = async (what, where, language, size) => {
		const text = await where.innerText();
		assert.doesNotMatch(text, /office\.\w|\{\w+/, `${what} ${language}: every word is there`);
		if (language !== 'en') assert.deepEqual(english(text), [], `${what} ${language}: ${text}`);
		await page.waitForTimeout(300);
		await app.picture(page, `${what}-${language}${size}`);
	};
	const more = (language) => page.getByRole('button', { name: say(language, 'office.frame.tool_options', { tool: say(language, 'places.sheets') }), exact: true });
	const menu = async (language) => { await more(language).click(); const list = page.getByRole('menu').last(); await list.waitFor(); return list; };
	const pick = async (language, key) => (await menu(language)).getByRole('menuitem', { name: say(language, key) }).first().click();
	const dialog = page.getByRole('dialog').last();
	const gone = async () => { await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' }); };

	// ---- Before somebody uses it for the first time ----
	const host = page.locator('.workspace-gate');
	await page.evaluate(async (id) => { (await import('/src/lib/workspaces/bridge.ts')).openWorkspace('sheets', { id }); }, sheet.id);
	for (const language of LANGUAGES) {
		await app.setLanguage(page, language);
		for (const [size, viewport] of SIZES) { await page.setViewportSize(viewport); await host.waitFor(); await looks('frame-gate', host, language, size); }
	}
	await app.setLanguage(page, 'en'); await page.setViewportSize(SIZES[0][1]);
	await open(page, 'sheets', sheet);
	console.log('- the card that turns Sheets on');

	// ---- While it is private ----
	for (const language of LANGUAGES) {
		await app.setLanguage(page, language);
		for (const [size, viewport] of SIZES) {
			await page.setViewportSize(viewport);
			await looks('frame-private', await menu(language), language, size);
			await page.keyboard.press('Escape');
			await pick(language, 'office.menu.shortcuts'); await dialog.waitFor();
			await looks('frame-keys', dialog, language, size);
			assert.deepEqual(await dialog.locator('dt, dd').evaluateAll((all) => { const edge = all[0].closest('[role="dialog"]').getBoundingClientRect().right; return all.filter((one) => one.getBoundingClientRect().right > edge || one.scrollWidth > one.clientWidth + 1).map((one) => one.textContent); }), [], `shortcuts ${language}${size}: nothing is cut off`);
			await gone();
		}
	}
	console.log('- the menu of a private file and the list of shortcuts');

	// ---- Sharing it ----
	await app.setLanguage(page, 'en'); await page.setViewportSize(SIZES[0][1]);
	await page.getByRole('button', { name: 'Share…', exact: true }).click(); await dialog.waitFor();
	await dialog.getByLabel('Person', { exact: true }).selectOption({ label: 'ben' });
	await dialog.getByRole('button', { name: 'Add person', exact: true }).click();
	await dialog.getByRole('button', { name: 'Share', exact: true }).click();
	await dialog.waitFor({ state: 'hidden', timeout: 30_000 });
	await choose(page, 'B1');
	await page.getByRole('button', { name: 'Review', exact: true }).click();
	const comments = page.locator('.workspace-reviews');
	for (const text of ['Is this with heating?', 'I think so']) {
		await comments.locator('textarea').fill(text);
		await comments.getByRole('button', { name: 'Comment', exact: true }).click();
		await comments.getByText(text, { exact: true }).waitFor();
	}
	await comments.getByRole('button', { name: 'Resolve', exact: true }).first().click();
	await comments.getByRole('button', { name: 'Reopen', exact: true }).waitFor();
	await comments.getByRole('button', { name: 'Reply', exact: true }).last().click();
	await comments.locator('textarea').fill('640');

	for (const language of LANGUAGES) {
		await app.setLanguage(page, language);
		for (const [size, viewport] of SIZES) {
			await page.setViewportSize(viewport);
			// What people wrote themselves stays as they wrote it.
			for (const own of ['Is this with heating?', 'I think so']) assert.equal(await comments.getByText(own, { exact: true }).count(), 1);
			await comments.scrollIntoViewIfNeeded();
			// The name of the file and who can read it, whole, also on a phone.
			assert.deepEqual(await page.locator('.oeh-title, .stage-a__lead .w-seal').evaluateAll((all) => all.filter((one) => one.scrollWidth > one.clientWidth + 1 || one.getBoundingClientRect().right > one.closest('.stage-a__lead').getBoundingClientRect().right + 1).map((one) => one.value ?? one.textContent)), [], `the file's name and its label ${language}${size}`);
			const words = (await comments.innerText()).replace('Is this with heating?', '').replace('I think so', '');
			assert.doesNotMatch(words, /office\.\w|\{\w+/);
			if (language !== 'en') assert.deepEqual(english(words), [], `comments ${language}: ${words}`);
			await app.picture(page, `frame-comments-${language}${size}`);
			await looks('frame-shared', await menu(language), language, size);
			await page.keyboard.press('Escape');
			if (size) await pick(language, 'office.editor.share');
			else await page.getByRole('button', { name: say(language, 'office.editor.share'), exact: true }).click();
			await dialog.waitFor();
			await looks('frame-share', dialog, language, size);
			await gone();
			await pick(language, 'office.editor.discuss_in_chat'); await dialog.waitFor();
			await looks('frame-discuss', dialog, language, size);
			await gone();
		}
	}
	console.log('- sharing, comments, the menu of a shared file and "Discuss in chat"');

	// ---- Freezing ----
	await app.setLanguage(page, 'th'); await page.setViewportSize(SIZES[0][1]);
	await pick('th', 'office.menu.freeze'); const question = page.getByRole('alertdialog'); await question.waitFor();
	await looks('frame-freeze', question, 'th', '');
	await question.getByRole('button', { name: say('th', 'office.menu.freeze'), exact: true }).click();
	await page.getByText(say('th', 'office.freeze.done')).waitFor();
	console.log('- freezing asks and answers in the language too');

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('office frame: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
