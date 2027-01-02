// What somebody writes in the Journal and hasn't saved stays: on another day, in another view of My
// Planner, in a chat, in the list, and behind a link. Save and Cancel end it. Reloads, two windows and signing out
// are in drafts-stay-browser-smoke.mjs.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
try {
	const ann = await app.api.register('ann_fixture');
	const page = await app.tab(await app.device({ viewport: { width: 1720, height: 900 }, deviceScaleFactor: 1 }), ann);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	await openWorkspace(page, WORKSPACES.planner);
	const view = (name) => page.getByRole('tab', { name, exact: true }).click();
	const text = page.locator('.jr-text'), button = (name) => page.getByRole('button', { name, exact: true });
	const reads = async (words, why) => { await text.waitFor(); assert.equal(await text.inputValue(), words, why); };
	const line = page.locator('.journal .unfinished').filter({ hasText: 'Not saved yet' });

	await view('Journal');
	await button('New entry').click();
	await text.fill('The roof leaks again.');
	await view('Board');
	await page.locator('.view-board').waitFor();
	await view('Journal');
	await reads('The roof leaks again.', 'after looking at the board');

	await openWorkspace(page, WORKSPACES.chat);
	await text.waitFor({ state: 'detached' });
	await openWorkspace(page, WORKSPACES.planner);
	await view('Journal');
	await reads('The roof leaks again.', 'after looking into the chat');

	await button('Previous day').click();
	await text.waitFor({ state: 'detached' });
	await button('Next day').click();
	await reads('The roof leaks again.', 'after looking at the day before');

	await page.locator('.jr-crumb__back').click();
	await line.waitFor();
	await app.picture(page, 'journal-not-saved');
	await app.resize(page, { width: 390, height: 844 });
	await line.scrollIntoViewIfNeeded();
	await app.picture(page, 'journal-not-saved-phone');
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'nothing sticks out on a phone');
	await app.resize(page, { width: 1720, height: 900 });
	await button('Go on writing').click();
	await reads('The roof leaks again.', 'from the line in the list');

	// It is on the device: closing asks nothing.
	assert.equal(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true, 'closing asks although it is kept');
	await button('Save entry').click();
	await page.locator('.jr-entry--page').getByText('The roof leaks again.').waitFor();
	assert.equal(await page.evaluate(async () => (await import('/src/lib/business/journalDrafts.ts')).unsavedJournalDays().length), 0, 'saved is saved');

	// Changing a saved entry, then a link to a task: the change waits, and the entry still has its old words.
	await button('Edit entry').click();
	await text.fill('The roof leaks again. Called Theo.');
	await page.evaluate(async () => (await import('/src/lib/business/plannerBoard.ts')).requestPlannerOpen('day', '2026-12-31'));
	await page.getByRole('dialog').first().waitFor();
	await page.keyboard.press('Escape');
	await page.getByRole('dialog').first().waitFor({ state: 'detached' });
	await view('Journal');
	await reads('The roof leaks again. Called Theo.', 'after a link');
	await button('Cancel').click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Discard', exact: true }).click();
	await page.locator('.jr-entry--page').getByText('The roof leaks again.', { exact: true }).waitFor();
	await page.locator('.jr-crumb__back').click();
	await page.locator('.jr-title').waitFor();
	assert.equal(await line.count(), 0, 'Cancel throws it away');
	// Opened and nothing changed: nothing waits.
	await page.locator('.jr-entry__edit').first().click();
	await text.waitFor();
	await page.locator('.jr-crumb__back').click();
	assert.equal(await line.count(), 0, 'an entry that was only looked at');
	assert.deepEqual(errors, []);
	console.log('ok  what is not saved in the Journal waits');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
