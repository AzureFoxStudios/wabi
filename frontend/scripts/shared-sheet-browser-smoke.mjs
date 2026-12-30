// Two people in one shared spreadsheet, and a server that says no.
// What the app can put into a sheet reaches the other person. A server that refuses a change must not hold up
// everything after it: the app says so in plain words, stops sending the same pile over and over, still brings in
// what others write, and goes on by itself once the server takes it. Documents and slides share that loop.
// An older server gets none of the newer things in a shared sheet, and the person is told why.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

// Four pages of one machine ask the server every 1.2 seconds, and the limit counts by address.
const app = await startApp(chromium, { WABI_RATE_LIMIT_RPS: '200' });
const LANGUAGES = ['en', 'es', 'th'];
const OLDER = {
	en: 'This server runs an older Wabi that doesn’t know IFERROR yet. Ask whoever runs it to update Wabi.',
	es: 'Este servidor usa una versión anterior de Wabi que aún no conoce IFERROR. Pide a quien lo administra que actualice Wabi.',
	th: 'เซิร์ฟเวอร์นี้ใช้ Wabi รุ่นเก่าที่ยังไม่รู้จัก IFERROR ขอให้ผู้ดูแลเซิร์ฟเวอร์อัปเดต Wabi'
};
const SHEET = 'sheets', DOCUMENT = 'documents', SLIDES = 'present';

/** Opens a file the way its link does. */
async function open(page, tool, { id, title }) {
	await page.evaluate(async ([tool, id]) => { (await import('/src/lib/workspaces/bridge.ts')).openWorkspace(tool, { id }); }, [tool, id]);
	const editor = page.locator(`[data-workspace-tool="${tool}"] .wabi-workspace`), on = page.getByRole('button', { name: /^Turn on (Sheets|Present)$/ });
	await editor.or(on).first().waitFor({ timeout: 60_000 });
	if (await on.isVisible()) await on.click();
	await editor.waitFor();
	await page.waitForFunction((title) => document.querySelector('.oeh-title')?.value === title, title);
}
/** A new private file of this person, made by the app's own code. */
const create = (page, tool, title) => page.evaluate(async ([tool, title]) => {
	const [{ captureScope }, { createArtifact }] = await Promise.all([import('/src/lib/workspaces/bridge.ts'), import('/src/lib/workspaces/session.ts')]);
	const seed = tool === 'documents' ? () => {} : (await import(/* @vite-ignore */ `/src/lib/workspaces/${tool}/model.ts`)).initialize;
	const file = await createArtifact(await captureScope(), tool === 'documents' ? 'document' : tool, title, (doc) => seed(doc.getMap('data')), tool === 'documents' ? 'markdown' : 'native');
	const { id } = file;
	await file.close();
	return { id, title };
}, [tool, title]);
const dialog = (page) => page.getByRole('dialog', { name: /^Share / });
async function shareWith(page, person) {
	await page.getByRole('button', { name: 'Share…', exact: true }).click();
	await page.getByLabel('Person', { exact: true }).selectOption(String(person.id));
	await page.getByRole('button', { name: 'Add person', exact: true }).click();
	await dialog(page).getByRole('button', { name: 'Share', exact: true }).click();
}

const choose = async (page, cell) => { const name = page.locator('.sheet-formula__name'); await name.fill(cell); await name.press('Enter'); };
const type = async (page, cell, text) => { await choose(page, cell); const bar = page.locator('.sheet-formula__input'); await bar.fill(text); await bar.press('Enter'); };
const cell = (page, name) => page.locator(`.sheet-grid tbody tr[aria-rowindex="${Number(name.slice(1)) + 1}"] td`).nth(name.charCodeAt(0) - 65);
const shows = (page, name, text) => cell(page, name).getByText(text, { exact: true }).waitFor({ timeout: 30_000 });
const looks = (page, name, property, value) => cell(page, name).evaluate((node, [property, value]) => new Promise((done, failed) => {
	const end = Date.now() + 30_000;
	const look = () => { const now = getComputedStyle(node)[property]; if (now.includes(value)) done(); else if (Date.now() > end) failed(new Error(`${property} stayed ${now}`)); else setTimeout(look, 100); };
	look();
}), [property, value]);
const panel = async (page, entry, name) => {
	await page.getByRole('button', { name: 'More spreadsheet tools', exact: true }).click();
	await page.getByRole('menuitem', { name: entry }).click();
	return page.getByRole('region', { name, exact: true });
};
const notice = (page) => page.locator('.workspace-notice');
/** The same screen on a desk and as narrow as a phone. */
async function pictures(page, name) {
	await app.picture(page, name);
	await page.setViewportSize({ width: 390, height: 844 });
	await app.picture(page, `${name}-narrow`);
	await page.setViewportSize({ width: 1280, height: 900 });
}

/** A server between this page and the real one: `says` answers a request instead of it, or returns nothing. */
async function between(page, says) {
	const seen = { piles: 0 };
	await page.route('**/api/workspace/artifacts/*/sync', async (route) => {
		const pile = route.request().postDataJSON().update !== undefined;
		if (pile) seen.piles++;
		const answer = says(pile);
		if (answer === 'away') await route.abort('connectionrefused');
		else if (answer) await route.fulfill({ status: answer, contentType: 'application/json', body: '{"error":"Workbook contains an unsupported field","type":"bad_request"}' });
		else await route.continue();
	});
	return seen;
}
const pause = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
async function until(done, what) {
	for (const end = Date.now() + 30_000; !done(); await pause(0.1)) assert(Date.now() < end, what);
}
/** The notice in every language: nothing of the server's own words, nothing left untranslated, nothing cut off. */
async function read(page, name) {
	const texts = [];
	for (const language of LANGUAGES) {
		await app.setLanguage(page, language);
		const text = (await notice(page).innerText()).replace(/\s+/g, ' ');
		assert.doesNotMatch(text, /unsupported|office\.|\{|400/i, `${name} ${language}: ${text}`);
		const squeezed = await notice(page).evaluate((node) => {
			const lines = (part) => Math.round(part.getBoundingClientRect().height / parseFloat(getComputedStyle(part).lineHeight));
			return { over: node.scrollWidth - node.clientWidth, title: lines(node.querySelector('.w-notice__title')), text: lines(node.querySelector('.w-notice__text')) };
		});
		assert(squeezed.over <= 0 && squeezed.title <= 3 && squeezed.text <= 5, `${name} ${language}: ${JSON.stringify(squeezed)}`);
		texts.push(text);
		await app.picture(page, `${name}-${language}`);
	}
	assert.equal(new Set(texts).size, LANGUAGES.length, texts.join('\n'));
	await app.setLanguage(page, 'en');
	return texts[0];
}

const errors = [];
try {
	// The first account owns the server. The app takes its owner to the set-up and new people to Welcome first.
	const owner = await app.api.register('owner'), anna = await app.api.register('anna'), ben = await app.api.register('ben');
	for (const person of [anna, ben]) await app.api('/server-center/reception/complete', { token: person.token });
	await app.api('/workspace/capabilities', { token: owner.token, method: 'PUT', body: { sheets: true, present: true } });
	const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
	const [annas, bens] = [await app.device(), await app.device()];
	const tab = async (device, person) => { const page = await app.tab(device, person); page.on('pageerror', (error) => errors.push(error.message)); return page; };
	const a = await tab(annas, anna);
	let b = await tab(bens, ben);

	// ---- What one puts in, the other sees ----
	const sheet = await create(a, SHEET, 'Budget');
	await open(a, SHEET, sheet);
	await type(a, 'A1', '10'); await type(a, 'B1', 'ten');
	await shareWith(a, ben);
	await dialog(a).waitFor({ state: 'hidden' });
	await open(b, SHEET, sheet);
	await type(a, 'C1', '=VLOOKUP(10,A1:B1,2,FALSE)');
	await shows(b, 'C1', 'ten');
	await choose(b, 'B1'); await b.getByRole('button', { name: 'Underline', exact: true }).click();
	await looks(a, 'B1', 'textDecorationLine', 'underline');
	await choose(a, 'A1');
	const rules = await panel(a, /^Conditional formatting/, 'Conditional formatting');
	await rules.getByLabel('Value', { exact: true }).fill('5');
	await rules.getByRole('button', { name: 'Add rule', exact: true }).click();
	await looks(b, 'A1', 'backgroundColor', 'rgb(255, 199, 206)');
	await type(b, 'A2', 'typed after all of that');
	await shows(a, 'A2', 'typed after all of that');
	console.log('- a function, an underline and a color rule reach the other person, and so does what comes after');

	// ---- A color rule could hide a protected number ----
	await choose(a, 'A1');
	await (await panel(a, /^Protected ranges/, 'Protected ranges')).getByRole('button', { name: 'Protect selected range', exact: true }).click();
	await cell(b, 'A1').and(b.locator('[aria-readonly="true"]')).waitFor();
	const theirs = await panel(b, /^Conditional formatting/, 'Conditional formatting');
	await choose(b, 'A1');
	await theirs.getByText('Part of this range is protected. Only the owner can color it.').waitFor();
	assert(await theirs.getByRole('button', { name: 'Add rule', exact: true }).isDisabled());
	assert.equal(await theirs.getByRole('button', { name: 'Remove', exact: true }).count(), 0, "the owner's rule over a protected cell is the owner's to remove");
	await pictures(b, 'protected-color-rule');
	await choose(b, 'B3');
	assert(await theirs.getByRole('button', { name: 'Add rule', exact: true }).isEnabled());
	console.log('- nobody but the owner can color a protected cell');

	// ---- The server refuses something in Ben's changes ----
	let answer = 400;
	const seen = await between(b, (pile) => answer === 'away' ? answer : pile && answer);
	await type(b, 'B3', 'held back');
	await notice(b).waitFor();
	assert.match(await read(b, 'refused'), /^This server won’t take something in this spreadsheet/);
	seen.piles = 0;
	await type(a, 'A3', 'from Anna meanwhile');
	await shows(b, 'A3', 'from Anna meanwhile');
	await pause(12);
	assert.equal(seen.piles, 0, 'the refused pile went out again and again');
	await type(b, 'B4', 'one more');
	await pause(3);
	assert(seen.piles >= 1 && seen.piles <= 2, `one more change is a reason to ask again, once: ${seen.piles}`);
	assert.equal((await cell(a, 'B3').innerText()).trim(), '');
	// The server goes away and comes back as one that takes it: nobody has to touch anything.
	answer = 'away'; await pause(5); answer = undefined;
	await shows(a, 'B3', 'held back'); await shows(a, 'B4', 'one more');
	await notice(b).waitFor({ state: 'detached' });
	console.log('- a refusal says so, stays quiet, lets the others through and is over by itself');

	// ---- An older server ----
	await b.close(); b = await tab(bens, ben);
	let old = true, asked = 0;
	await b.route('**/api/workspace/capabilities', async (route) => {
		asked++;
		const response = await route.fetch(), { sheetRules, ...body } = await response.json();
		await route.fulfill({ response, json: old ? body : { ...body, sheetRules } });
	});
	await open(b, SHEET, sheet);
	await type(b, 'C3', '=SUM(A1:A1)'); await shows(a, 'C3', '10');
	await type(b, 'C4', '=IFERROR(1/0,"none")');
	const again = b.locator('.sheet-formula__input');
	for (const language of LANGUAGES) {
		await app.setLanguage(b, language);
		await again.press('Enter');
		await b.locator('.sheet-notice').getByText(OLDER[language], { exact: true }).waitFor();
		await pictures(b, `older-server-${language}`);
	}
	await app.setLanguage(b, 'en');
	// It was updated in the meantime: the next try goes through.
	old = false; asked = 0;
	await again.press('Enter'); await until(() => asked, 'the server was not asked again');
	await pause(1); await again.press('Enter');
	await shows(a, 'C4', 'none');
	console.log('- an older server gets no newer things, and an updated one is noticed');

	const kept = await create(b, SHEET, 'Not shared yet');
	await open(b, SHEET, kept);
	await type(b, 'A1', '=IFERROR(1/0,"none")'); await shows(b, 'A1', 'none');
	await choose(b, 'A1'); await b.getByRole('button', { name: 'Underline', exact: true }).click();
	old = true;
	await shareWith(b, anna);
	await dialog(b).getByText(/^This server runs an older Wabi that doesn’t know everything in this spreadsheet yet: IFERROR, underlined text\./).waitFor();
	await pictures(b, 'older-server-sharing');
	old = false;
	await dialog(b).getByRole('button', { name: 'Share', exact: true }).click();
	await dialog(b).waitFor({ state: 'hidden' });
	console.log('- sharing says what an older server would stumble over, before it does');

	// ---- The same loop carries documents and slides, here on a phone ----
	const small = await tab(await app.device(phone), ben);
	for (const [tool, name, write, arrives] of [
		[DOCUMENT, 'document', async (page, text) => { await page.locator('.cm-content').click(); await page.keyboard.press('Control+End'); await page.keyboard.insertText(text); }, (page, text) => page.locator('.cm-content').getByText(text).first().waitFor({ timeout: 30_000 })],
		[SLIDES, 'presentation', (page, text) => page.getByLabel('Slide title', { exact: true }).fill(text), (page, text) => page.waitForFunction((text) => [...document.querySelectorAll('input, textarea')].some((field) => field.value === text), text, { timeout: 30_000 })]
	]) {
		const file = await create(a, tool, `A ${name}`);
		await open(a, tool, file);
		await shareWith(a, ben);
		await dialog(a).waitFor({ state: 'hidden' });
		await open(small, tool, file);
		await write(a, 'Hello Ben. '); await arrives(small, 'Hello Ben. ');
		let refused = 400;
		const counted = await between(small, (pile) => pile && refused);
		await write(small, 'Held back.');
		await notice(small).waitFor();
		assert.match(await read(small, `refused-${name}`), new RegExp(`^This server won’t take something in this ${name}`));
		counted.piles = 0;
		await pause(6);
		assert.equal(counted.piles, 0, `${name}: the refused pile went out again and again`);
		refused = undefined;
		await notice(small).getByRole('button', { name: 'Retry', exact: true }).click();
		await arrives(a, 'Held back.');
		await notice(small).waitFor({ state: 'detached' });
		await small.unrouteAll({ behavior: 'wait' });
		console.log(`- a ${name} on a phone: the same words, and Retry sends it`);
	}
	await open(small, SHEET, sheet);
	await between(small, (pile) => pile && 400);
	await type(small, 'A5', 'from the phone');
	await notice(small).waitFor();
	await read(small, 'refused-phone');

	assert.deepEqual(errors.filter((error) => !error.includes('ResizeObserver loop')), []);
	console.log('shared spreadsheet smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
