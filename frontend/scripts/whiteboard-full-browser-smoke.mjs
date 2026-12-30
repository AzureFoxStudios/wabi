// A whiteboard that fills up, and one on which somebody may not draw for a while. It is said in time and in plain
// words, what was drawn stays on that person's page, the page does not close without a question, and the others go on.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, skipOwnerSetup, WORKSPACES } from './smoke-shell.mjs';

const app = await startApp(chromium);
const store = '/src/lib/whiteboard/boardStore.ts';
const board = (page) => page.evaluate(async (store) => {
	const { boardStore } = await import(store);
	let unsaved;
	boardStore.subscribe((state) => { unsaved = state.isDirty; })();
	const { boardId, elements } = boardStore.getSnapshotDocument();
	return { boardId, ids: elements.map(({ id }) => id).sort(), unsaved };
}, store);
const until = async (page, wanted, message) => {
	for (let attempt = 0; attempt < 150; attempt++) {
		const now = await board(page);
		if (wanted(now)) return now;
		await page.waitForTimeout(100);
	}
	const { ids, unsaved } = await board(page);
	assert.fail(`${message}: ${ids.length} things, ${unsaved ? 'not saved' : 'saved'}`);
};
/** Draw a line with the mouse, and say which one it is. */
const draw = async (page, x, y) => {
	const before = (await board(page)).ids;
	const box = await page.locator('.whiteboard-stage canvas').last().boundingBox();
	await page.mouse.move(box.x + x, box.y + y);
	await page.mouse.down();
	await page.mouse.move(box.x + x + 60, box.y + y + 20, { steps: 6 });
	await page.mouse.up();
	const { ids } = await until(page, ({ ids }) => ids.length > before.length, 'a line is on the board');
	return ids.find((id) => !before.includes(id));
};
/** Add long lines, with every digit a mouse gives, until the board takes this much of the 2 MB a server keeps. How many there are now. */
const fill = (page, name, part) => page.evaluate(async ({ store, name, part }) => {
	const { boardStore } = await import(store);
	for (let n = 0; boardStore.bytes() < part * 2 * 1024 * 1024; n++) {
		const row = boardStore.getSnapshotDocument().elements.length;
		boardStore.addElement({
			id: `${name}-${n}`, type: 'stroke', x: 0, y: 0, width: 700, height: 20, zIndex: 0, layerId: 'layer-default', opacity: 1, strokeColor: '#3366cc', strokeWidth: 2, updatedAt: Date.now(),
			points: Array.from({ length: 1000 }, (_, i) => ({ x: 330 + i / 1.6180339887, y: 70 + row * 9 + Math.sin(i / 7 + row) * 6, pressure: 0.5 }))
		});
	}
	return boardStore.getSnapshotDocument().elements.length;
}, { store, name, part });
const erase = (page, ids) => page.evaluate(async ({ store, ids }) => (await import(store)).boardStore.deleteElements(ids), { store, ids });
/** Whether the browser would ask before it closes this page. */
const asks = (page) => page.evaluate(() => {
	const closing = new Event('beforeunload', { cancelable: true });
	window.dispatchEvent(closing);
	return closing.defaultPrevented;
});

try {
	const [owner, member] = [await app.api.register('owner_fixture'), await app.api.register('member_fixture')];
	const ann = await app.tab(await app.device({ deviceScaleFactor: 1 }), owner);
	const ben = await app.tab(await app.device({ deviceScaleFactor: 1, viewport: { width: 390, height: 780 } }), member);
	await skipOwnerSetup(ann);
	for (const page of [ann, ben]) {
		await openWorkspace(page, WORKSPACES.whiteboard);
		await page.locator('.whiteboard-stage').waitFor();
		await page.getByText('Joining board').waitFor({ state: 'detached' });
		await page.evaluate(async (store) => (await import(store)).boardStore.setTool('pen'), store);
	}
	const [annTold, benTold] = [ann.locator('.wb-notice'), ben.locator('.wb-notice')];

	// It fills up: both are told, and whoever closes that sees it once more shortly before the end.
	const early = await fill(ann, 'old', 0.81);
	await until(ben, ({ ids }) => ids.length === early, 'he sees all of it');
	await until(ann, ({ unsaved }) => !unsaved, 'and it is saved');
	for (const told of [annTold, benTold]) await told.getByText('This board is more than 80% full').waitFor();
	await app.picture(ann, 'whiteboard-almost-full');
	await app.picture(ben, 'whiteboard-almost-full-phone');
	await annTold.getByRole('button', { name: 'Dismiss' }).click();
	await annTold.waitFor({ state: 'detached' });
	const late = await fill(ann, 'more', 0.951);
	await annTold.getByText('This board is more than 95% full').waitFor();
	await until(ann, ({ unsaved }) => !unsaved, 'that is saved as well');
	assert.equal(await asks(ann), false, 'nothing is lost with the page');

	// Full. What she adds is on her page only, she can take a copy of all of it, and he goes on.
	const all = await fill(ann, 'too much', 1.05);
	await annTold.getByText('This board is full').waitFor();
	await app.picture(ann, 'whiteboard-full');
	const copy = ann.waitForEvent('download');
	await annTold.getByRole('button', { name: 'Save a copy' }).click();
	assert.equal(JSON.parse(await readFile(await (await copy).path(), 'utf8')).elements.length, all, 'the copy holds what is not saved, too');
	const his = await draw(ben, 200, 500);
	await until(ben, ({ unsaved }) => !unsaved, 'he can still save');
	await until(ann, ({ ids, unsaved }) => ids.includes(his) && ids.length === all + 1 && unsaved, 'and she has his line next to hers');
	assert.equal((await board(ben)).ids.length, late + 1, 'what does not fit is not on his board');
	assert.equal(await asks(ben), false);
	const question = ann.waitForEvent('dialog');
	await ann.close({ runBeforeUnload: true });
	assert.equal((await question).type(), 'beforeunload', 'the browser asks her before it closes the page');
	await (await question).dismiss();

	// Room again: it is saved by itself.
	await erase(ben, Array.from({ length: 10 }, (_, n) => `old-${n}`));
	await until(ann, ({ ids, unsaved }) => ids.length === all - 9 && !unsaved, 'hers is saved once there is room');
	await until(ben, ({ ids, unsaved }) => ids.length === all - 9 && !unsaved, 'and he has it');
	assert.equal(await asks(ann), false);
	await erase(ann, (await board(ann)).ids.filter((id) => id !== his));
	await until(ben, ({ ids, unsaved }) => ids.length === 1 && !unsaved, 'the board is almost empty');
	await annTold.waitFor({ state: 'detached' });

	// He is timed out in this channel, and does not know it. What he draws is refused.
	const channelId = (await board(ben)).boardId.replace('channel:', '');
	const request = async (path, options) => {
		const { status, body } = await app.api(path, { token: owner.token, ...options });
		assert.equal(status, 200, `${path}: ${JSON.stringify(body)}`);
		return body;
	};
	const { id: messageId } = await request('/messages', { token: member.token, body: { channel_id: channelId, content: 'turnip' } });
	const { report } = await request('/server-center/reports', { body: { channelId, messageId, reason: 'Too many turnips' } });
	await request(`/server-center/reports/${report.id}/action`, { body: { kind: 'channel_timeout', minutes: 5, reason: 'Too many turnips' } });
	const refused = await draw(ben, 200, 420);
	await benTold.getByText('What you drew is not saved').waitFor();
	await benTold.getByText('You can look at this board, but not draw on it right now.').waitFor();
	await app.picture(ben, 'whiteboard-refused-phone');
	await benTold.getByRole('button', { name: 'Retry' }).click();
	await benTold.getByText('What you drew is not saved').waitFor();
	assert.equal((await board(ann)).ids.includes(refused), false, 'nobody else has it');
	await openWorkspace(ben, WORKSPACES.chat);
	await ben.waitForTimeout(1000);
	assert.equal(await asks(ben), true, 'also in the chat the page does not close without a question');

	// It is over: opening the board again saves what is still there.
	await request(`/server-center/members/${member.id}/timeouts/lift`, {});
	await openWorkspace(ben, WORKSPACES.whiteboard);
	await until(ann, ({ ids }) => ids.includes(refused), 'she gets the line he drew then');
	await until(ben, ({ ids, unsaved }) => ids.length === 2 && !unsaved, 'and it is saved');
	assert.equal(await benTold.count(), 0);
	assert.equal(await asks(ben), false);
	console.log('PASS whiteboard full');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
