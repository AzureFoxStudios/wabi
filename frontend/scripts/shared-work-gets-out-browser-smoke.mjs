// What somebody types into a shared file reaches the others, also when they close it too early, lose the connection
// or come back after the owner froze it. Nothing has to be opened again for that, and the list says what still waits.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium, { WABI_RATE_LIMIT_RPS: '200' });
const LANGUAGES = ['en', 'es', 'th'];
const words = Object.fromEntries(await Promise.all(LANGUAGES.map(async (language) => [language, JSON.parse(await readFile(new URL(`../src/lib/i18n/locales/${language}.json`, import.meta.url), 'utf8'))])));
const WAITS = { en: 'Not sent yet', es: 'Aún sin enviar', th: 'ยังไม่ได้ส่ง' };
const DRAFT = { en: 'Not published yet', es: 'Aún sin publicar', th: 'ยังไม่ได้เผยแพร่' };
const FROZEN = { en: 'The owner has frozen this document', es: 'El propietario ha congelado este documento', th: 'เจ้าของหยุดการแก้เอกสารนี้ไว้' };

const open = async (page, { id, title }) => {
	await page.evaluate(async (id) => { (await import('/src/lib/workspaces/bridge.ts')).openWorkspace('documents', { id }); }, id);
	await page.waitForFunction((title) => document.querySelector('.oeh-title')?.value === title, title, { timeout: 60_000 });
	await page.locator('.cm-content').waitFor();
};
const create = (page, title) => page.evaluate(async (title) => {
	const [{ captureScope }, { createArtifact }] = await Promise.all([import('/src/lib/workspaces/bridge.ts'), import('/src/lib/workspaces/session.ts')]);
	const file = await createArtifact(await captureScope(), 'document', title, () => {}, 'markdown'), { id } = file;
	await file.close();
	return { id, title };
}, title);
const dialog = (page) => page.getByRole('dialog', { name: /^Share / });
async function share(page, person) {
	await page.getByRole('button', { name: 'Share…', exact: true }).click();
	await page.getByLabel('Person', { exact: true }).selectOption(String(person.id));
	await page.getByRole('button', { name: 'Add person', exact: true }).click();
	await dialog(page).getByRole('button', { name: 'Share', exact: true }).click();
	await dialog(page).waitFor({ state: 'hidden' });
}
const write = async (page, text) => { await page.locator('.cm-content').click(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(text); };
const arrives = (page, text) => page.locator('.cm-content').getByText(text).first().waitFor({ timeout: 30_000 });
const library = async (page) => { await page.getByRole('button', { name: 'Documents library', exact: true }).click(); await page.locator('.workspace-library').waitFor(); };
const menu = async (page, entry) => { await page.getByRole('button', { name: 'Documents options', exact: true }).click(); await page.getByRole('menuitem', { name: entry }).click(); };
const card = (page, title) => page.locator('section[aria-labelledby="lib-local-document"] .workspace-card').filter({ hasText: title });
const canType = (page, yes) => page.waitForFunction((yes) => document.querySelector('.cm-content')?.getAttribute('contenteditable') === String(yes), yes, { timeout: 30_000 });
const notice = (page) => page.locator('.workspace-notice');
const status = (page, text) => page.locator('.oeh-status').getByText(text).waitFor({ timeout: 30_000 });

/** The same screen in every language, on a desk and as narrow as a phone; `look` says what has to stand there. */
async function everywhere(page, name, look) {
	for (const language of LANGUAGES) {
		// On a busy machine a language can fail to arrive; the app stays in English then, and asking again gets it.
		for (let tries = 0; tries < 3 && await page.evaluate(() => document.documentElement.lang) !== language; tries++) await app.setLanguage(page, language);
		await look(language);
		for (const [size, viewport] of [['', { width: 1280, height: 900 }], ['-narrow', { width: 390, height: 844 }]]) {
			await app.resize(page, viewport);
			const over = await page.locator('.workspace-library, .wabi-workspace').first().evaluate((node) => node.scrollWidth - node.clientWidth).catch(async (error) => {
				// Three times by 1 January 2027 the file was gone here, and nobody knows why yet.
				console.log(`Gone at ${name} ${language}${size}, ${page.url()} shows:`, await page.evaluate(() => document.body.innerText.slice(0, 1500)).catch(String));
				throw error;
			});
			assert(over <= 0, `${name} ${language}${size} is ${over}px too wide`);
			await app.picture(page, `${name}-${language}${size}`);
		}
		await page.setViewportSize({ width: 1280, height: 900 });
	}
	await app.setLanguage(page, 'en');
}

const errors = [];
try {
	const owner = await app.api.register('owner'), anna = await app.api.register('anna'), ben = await app.api.register('ben');
	for (const person of [anna, ben]) await app.api('/server-center/reception/complete', { token: person.token });
	await app.api('/workspace/capabilities', { token: owner.token, method: 'PUT', body: { sheets: true, present: true } });
	const tab = async (device, person) => { const page = await app.tab(device, person); page.on('pageerror', (error) => errors.push(error.message)); page.on('console', (line) => { if (line.text().includes('[i18n]')) console.log(line.text()); }); return page; };
	const annas = await app.device(), bens = await app.device(), a = await tab(annas, anna), b = await tab(bens, ben);

	// ---- The last words before closing ----
	const file = await create(a, 'Shopping list');
	await open(a, file); await share(a, ben);
	await open(b, file);
	await write(b, 'Milk. ');
	await library(b);
	await arrives(a, 'Milk.');
	console.log('- what somebody types right before closing reaches the others');

	// ---- A suggested wording, while the other one writes ----
	const plan = await create(a, 'Plan');
	await open(a, plan); await write(a, 'Monday\nBread\nThe end'); await share(a, ben);
	await open(b, plan); await arrives(b, 'The end');
	const wording = b.getByLabel('Proposed document text', { exact: true });
	const suggest = async (from, to) => { await b.getByRole('button', { name: 'Suggest wording', exact: true }).click(); await wording.fill((await wording.inputValue()).replace(from, to)); };
	const send = (name) => b.locator('.workspace-reviews__composer').getByRole('button', { name, exact: true }).click();
	const suggested = async (number) => { await b.waitForFunction((number) => document.querySelectorAll('.workspace-review__proposal pre').length === number, number); return (await b.locator('.workspace-review__proposal pre').allTextContents()).at(-1); };
	await b.getByRole('button', { name: /^(Comments|Review)/ }).first().click();
	await suggest('Monday', 'Tuesday');
	await write(a, '\nPS: bring a bag'); await arrives(b, 'PS: bring a bag');
	await send('Comment');
	assert.equal(await suggested(1), 'Tuesday\nBread\nThe end\nPS: bring a bag');
	await suggest('bring a bag', 'bring two bags');
	await write(a, ' and a box'); await arrives(b, 'and a box');
	await send('Comment');
	const clash = b.locator('.workspace-reviews__hint--stop');
	await everywhere(b, 'wording', () => clash.waitFor());
	assert.equal(await suggested(1), 'Tuesday\nBread\nThe end\nPS: bring a bag', 'nothing went out yet');
	assert.equal(await wording.inputValue(), 'Monday\nBread\nThe end\nPS: bring two bags');
	await send('Send it like this');
	assert.equal(await suggested(2), 'Monday\nBread\nThe end\nPS: bring two bags');
	// The first one was for a text that isn't there any more.
	await a.getByRole('button', { name: /^(Comments|Review)/ }).first().click();
	await a.waitForFunction(() => document.querySelectorAll('.workspace-review__proposal pre').length === 2);
	await everywhere(a, 'outdated', async (language) => {
		await a.locator('.workspace-review').first().getByRole('button', { name: words[language].office.comments.apply, exact: true }).click();
		await a.getByText(words[language].office.comments.outdated).first().waitFor();
		assert.equal(await a.locator('.workspace-notice').getByText(words[language].common.retry, { exact: true }).count(), 0, 'there is nothing to retry');
	});
	await a.locator('.workspace-review').last().getByRole('button', { name: 'Apply', exact: true }).click();
	await arrives(b, 'bring two bags');
	// Longer than a page of notes, and still there after closing.
	const long = 'A long line of words. '.repeat(6000);
	await suggest('Bread', long);
	await b.waitForTimeout(1500); await library(b); await open(b, plan);
	await menu(b, /^Private drafts/); await b.getByRole('button', { name: 'Go on with it', exact: true }).click();
	assert((await wording.inputValue()).includes(long), 'the long wording is kept');
	await b.getByRole('button', { name: 'Discard draft', exact: true }).click();
	console.log('- a suggested wording takes in what the other one wrote, and asks when both changed the same place');

	// ---- A comment arrives, but its answer doesn't, and then it gets corrected ----
	const comment = b.locator('.workspace-reviews__composer textarea').first(), sendComment = b.locator('.workspace-reviews__actions .w-btn--primary');
	const bodies = (page) => page.locator('.workspace-review__body').allTextContents();
	await everywhere(b, 'arrived', async (language) => {
		await b.route(/\/artifacts\/[^/]+\/reviews$/, async (route) => { await route.fetch(); await route.abort(); }, { times: 1 });
		await comment.fill(`Bring bred ${language}`); await sendComment.click();
		await b.waitForFunction(() => !document.querySelector('.workspace-reviews__actions .w-btn--primary').disabled);
		await comment.fill(`Bring bread ${language}`); await sendComment.click();
		await b.getByText(words[language].office.comments.earlier_arrived).first().waitFor();
		assert.equal(await comment.inputValue(), `Bring bread ${language}`, 'the corrected comment is still there');
	});
	await sendComment.click();
	await a.waitForFunction(() => [...document.querySelectorAll('.workspace-review__body')].some((node) => node.textContent === 'Bring bread th'), undefined, { timeout: 30_000 });
	assert.deepEqual((await bodies(a)).filter((body) => body.startsWith('Bring')), ['Bring bred en', 'Bring bred es', 'Bring bred th', 'Bring bread th'], 'each arrived once');
	await open(a, file);
	console.log('- a comment whose answer got lost arrives once, and the corrected one is kept');

	// ---- Typed without a connection, closed, and never opened again ----
	await open(b, file); await arrives(b, 'Milk.');
	for (const language of [...LANGUAGES, 'en']) await app.setLanguage(b, language); // each is loaded once, before the connection goes
	await bens.setOffline(true);
	await write(b, 'Bread, from the train. ');
	await status(b, 'Offline · changes saved here');
	await library(b);
	await everywhere(b, 'library-waiting', (language) => card(b, file.title).getByText(WAITS[language], { exact: true }).waitFor());
	await write(a, 'Eggs, from home. ');
	await bens.setOffline(false);
	await arrives(a, 'Bread, from the train.');
	await card(b, file.title).waitFor();
	await card(b, file.title).getByText(WAITS.en).waitFor({ state: 'detached' });
	await open(b, file); await arrives(b, 'Eggs, from home.');
	const text = await a.locator('.cm-content').innerText();
	assert.equal(text.split('Bread').length, 2, `sent once: ${text}`);
	console.log('- what was typed without a connection goes out by itself once it is back');

	// ---- The owner freezes it ----
	await menu(a, 'Freeze live editing');
	await a.getByRole('alertdialog').getByRole('button', { name: 'Freeze live editing', exact: true }).click();
	await canType(b, false);
	await everywhere(b, 'frozen', (language) => notice(b).getByText(FROZEN[language], { exact: true }).waitFor());
	await write(a, 'Only when I say so. ');
	await status(a, 'Saved here · not published yet');
	await a.keyboard.press('Control+s');
	await a.getByText('Saved on this device. The others see it when you press “Publish revision”.').waitFor();
	assert(!(await b.locator('.cm-content').innerText()).includes('Only when I say so.'));

	// The owner has a second computer with a draft of its own.
	const second = await tab(await app.device(), anna);
	await open(second, file); await write(second, 'From the other computer. ');
	await status(second, 'Saved here · not published yet');
	await a.getByRole('button', { name: 'Publish revision', exact: true }).click();
	await arrives(b, 'Only when I say so.');
	await library(second);
	await everywhere(second, 'library-draft', (language) => card(second, file.title).getByText(DRAFT[language], { exact: true }).waitFor());
	await open(second, file);
	await second.getByRole('button', { name: 'Publish revision', exact: true }).click();
	await arrives(b, 'From the other computer.');
	assert.equal(await notice(second).count(), 0);
	console.log('- a frozen file: nobody else writes in it, and its owner publishes from two computers');

	// ---- … and opens it again ----
	await menu(a, 'Resume collaboration…');
	await dialog(a).getByRole('button', { name: 'Share', exact: true }).click();
	await dialog(a).waitFor({ state: 'hidden' });
	await canType(b, true);
	await notice(b).waitFor({ state: 'detached' });
	await write(b, 'And cheese. ');
	await arrives(a, 'And cheese.');
	console.log('- it goes on by itself when the owner opens the file for editing again');

	// ---- The sharing list has only people who can open the file ----
	await a.getByRole('button', { name: 'Share…', exact: true }).click();
	assert.deepEqual((await a.getByLabel('Person', { exact: true }).locator('option').allInnerTexts()).filter((name) => /ben|owner|Choose/.test(name)).length, 2);

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('shared work gets out: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
