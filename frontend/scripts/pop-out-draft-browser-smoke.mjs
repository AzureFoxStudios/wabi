// What is being typed in a window of its own is not lost: putting the panel back beside the page takes it along,
// also when the main window does it, and closing the window asks first. What cannot go along stays, and the window says why.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp, windowsOfTheirOwnPage } from './signed-in-page.mjs';

const app = await startApp(chromium);
const FILE = { name: 'kiln-plan.txt', mimeType: 'text/plain', buffer: Buffer.from('shelf one') };

try {
	const owner = await app.api.register('owner_fixture');
	assert.equal((await app.api('/channels', { token: owner.token, body: { name: 'handbook', channel_type: 'wiki' } })).status, 200);
	const device = await app.device();
	await windowsOfTheirOwnPage(device);
	const page = await app.tab(device, owner);
	const dock = page.locator('.right-panel');
	const field = (place) => place.locator('.composer__input');
	const channel = await page.evaluate(async () => {
		const { channels } = await import('/src/lib/channelStore.ts');
		let all;
		channels.subscribe((value) => { all = value; })();
		const { id, name } = all.find((one) => one.type === 'text');
		return { id, name };
	});
	const popOut = async (open, ready) => {
		const [popup] = await Promise.all([page.waitForEvent('popup'), open()]);
		popup.setDefaultTimeout(20_000);
		await ready(popup).waitFor();
		return popup;
	};
	const chatWindow = () => popOut(() => page.evaluate(async (channel) => (await import('/src/lib/detachedPanels.ts')).openChannelWindow(channel), channel), field);
	const closed = async (popup) => assert.ok(popup.isClosed() || await popup.waitForEvent('close').then(() => true));
	const dockButton = (popup) => popup.getByRole('button', { name: /beside/i });

	// Something typed beside the page before the window opened is still there, and what the window had follows it.
	await page.evaluate(async (channel) => {
		(await import('/src/lib/layoutStore.ts')).layoutStore.closeRightPanel();
		(await import('/src/lib/channelDockPanels.ts')).openChannelInDock(channel);
	}, channel);
	await field(dock).fill('Glaze on Tuesday.');
	let popup = await chatWindow();
	await dock.locator('.composer__input').waitFor({ state: 'detached' });
	await field(popup).fill('The kiln needs a new shelf before then.');
	await popup.locator('.composer input[type="file"]').first().setInputFiles(FILE);
	await popup.locator('.staged-file').waitFor();
	await dockButton(popup).click();
	await closed(popup);
	await field(dock).waitFor();
	await page.waitForFunction(() => document.querySelector('.right-panel .composer__input').value.includes('shelf'));
	assert.equal(await field(dock).inputValue(), 'Glaze on Tuesday.\n\nThe kiln needs a new shelf before then.');
	await dock.locator('.staged-file').waitFor();
	await app.picture(page, 'docked-with-its-draft');

	// The main window puts the panel back itself.
	await field(dock).fill('');
	popup = await chatWindow();
	await field(popup).fill('Two bags of clay.');
	await page.evaluate(async (id) => (await import('/src/lib/layoutStoreRightPanel.ts')).dockPanel(`channel:${id}`), channel.id);
	await closed(popup);
	await page.waitForFunction(() => document.querySelector('.right-panel .composer__input')?.value === 'Two bags of clay.');

	// Closing the window asks, as long as something in it is not sent.
	popup = await chatWindow();
	const questions = [];
	popup.on('dialog', (dialog) => { questions.push(dialog.type()); void (questions.length === 1 ? dialog.dismiss() : dialog.accept()); });
	await field(popup).click();
	await popup.keyboard.type('Not sent yet');
	await popup.close({ runBeforeUnload: true });
	await page.waitForTimeout(500);
	assert.deepEqual(questions, ['beforeunload'], 'closing asks');
	assert.equal(popup.isClosed(), false, 'and staying keeps the window');
	assert.equal(await field(popup).inputValue(), 'Not sent yet');
	await field(popup).fill('');
	await popup.close({ runBeforeUnload: true });
	await closed(popup);
	assert.equal(questions.length, 1, 'with nothing typed it does not ask');

	// A page being written in the wiki goes along too.
	const wikiWindow = () => popOut(() => page.evaluate(async () => (await import('/src/lib/detachedPanels.ts')).openPanelWindow('wiki')), (popup) => popup.getByRole('button', { name: 'New page' }).first());
	popup = await wikiWindow();
	popup.on('dialog', (dialog) => { questions.push('wiki'); void dialog.accept(); });
	await popup.getByRole('button', { name: 'New page' }).first().click();
	const title = (place) => place.locator('.wiki-title-input');
	await title(popup).fill('Firing schedule');
	await dockButton(popup).click();
	await closed(popup);
	await page.waitForFunction(() => [...document.querySelectorAll('.right-panel input')].some(({ value }) => value === 'Firing schedule'));
	assert.equal(questions.length, 1, 'nothing is lost, so nothing is asked');

	// With that page still being written there, another one cannot go along. Its window says so, and can be put back later.
	popup = await wikiWindow();
	await popup.getByRole('button', { name: 'New page' }).first().click();
	await title(popup).fill('Glaze tests');
	await dockButton(popup).click();
	const why = popup.getByText('another wiki page is being written in the main window');
	await why.waitFor();
	assert.equal(await title(popup).inputValue(), 'Glaze tests');
	assert.equal(await title(dock).inputValue(), 'Firing schedule');
	await app.picture(popup, 'stays-and-says-why');
	await title(dock).fill('');
	await dockButton(popup).click();
	await closed(popup);
	await page.waitForFunction(() => document.querySelector('.right-panel .wiki-title-input')?.value === 'Glaze tests');
	console.log('PASS pop-out draft');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
