// GOOD TEST. Without the repair both say "Delivery not confirmed", and the one that was lost itself is
//   never sent.
// A message on a connection that breaks, in the real app against a server of its own: the answer gets
// lost, or the message itself, or the line breaks off while it changes from polling to a websocket. Wabi
// sends it again without a word, and it is there once, for its writer, for the others and on the server.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { personOnline } from './history-pages.mjs';
import { runInPage } from './smoke-shell.mjs';

const app = await startApp(chromium);
let peer;
try {
	const { api } = app;
	const owner = await api.register('once_owner'), other = await api.register('once_peer');
	const { body: room } = await api('/channels', { token: owner.token, body: { name: 'weak line', channel_type: 'text' } });
	await api(`/channels/${room.id}/join`, { token: other.token });
	peer = (await personOnline(app.server.origin, other, 'once_peer')).socket;
	const heard = [];
	peer.on('message', ({ message }) => heard.push(message.text));
	peer.emit('join-channel', room.id);
	await new Promise((resolve) => peer.once('channel-messages', resolve));

	const until = async (what, when) => {
		for (let n = 0; n < 200; n++) { if (await when()) return; await new Promise((resolve) => setTimeout(resolve, 100)); }
		assert.fail(`${what} never happened`);
	};
	/** The room on this device, ready to be written in. */
	const opened = async (device) => {
		const page = await app.tab(device, owner);
		await runInPage(page, async (id) => (await import('/src/lib/channelNavigation.ts')).openChannel(id), room.id);
		const box = page.locator('.chat-container .composer__input');
		await box.waitFor();
		// Also a doubt that is gone again a moment later is one that its writer has read.
		await page.evaluate(() => {
			window.__doubts = [];
			new MutationObserver(() => {
				const text = document.querySelector('.message-delivery-row.is-failed')?.textContent.trim();
				if (text) window.__doubts.push(text);
			}).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
		});
		const rows = (text) => page.locator('.chat-container .message').filter({ hasText: text });
		/** It is there once, for everybody, and nobody has read a doubt. */
		const thereOnce = async (text) => {
			await until('the message being delivered', async () => heard.includes(text) && await rows(text).count() === 1 && !await rows(text).locator('.message-delivery-row').count());
			// A second copy would come about now, too.
			await page.waitForTimeout(1500);
			assert.equal(await rows(text).count(), 1, `${text}: on the screen once`);
			assert.deepEqual(await page.evaluate(() => window.__doubts), [], `${text}: no doubt on the way`);
			assert.equal(heard.filter((one) => one === text).length, 1, `${text}: the others heard it once`);
			const { body } = await api(`/messages/${room.id}`, { token: owner.token, method: 'GET' });
			assert.equal(body.messages.filter((one) => one.content === text).length, 1, `${text}: the server has it once`);
			console.log(`PASS ${text}`);
		};
		return { page, box, rows, thereOnce };
	};

	const first = await app.device({ viewport: { width: 1100, height: 800 } });
	const { page, box, rows, thereOnce } = await opened(first);
	for (const [text, lost] of [['the answer gets lost', 'answer'], ['the message gets lost', 'message']]) {
		await runInPage(page, async (lost) => {
			const { getSocket } = await import('/src/lib/socketConnection.ts');
			const socket = getSocket(), { emit, onevent } = socket;
			window.__break = () => { socket.emit = emit; socket.onevent = onevent; socket.io.engine.close(); };
			if (lost === 'answer') socket.onevent = function (packet) { if (!['message', 'message-accepted'].includes(packet.data[0])) onevent.call(this, packet); };
			else socket.emit = function (name, ...rest) { if (name === 'message') { window.__gone = true; return this; } return emit.call(this, name, ...rest); };
		}, lost);
		await box.fill(text);
		await box.press('Enter');
		await rows(text).locator('.message-delivery-row').waitFor();
		if (lost === 'answer') await until('the message reaching the server', () => heard.includes(text));
		else await page.waitForFunction(() => window.__gone);
		await page.evaluate(() => window.__break());
		await thereOnce(text);
	}
	await first.close();

	// Polling stops as soon as the websocket has answered. Here the websocket is gone right after that, before
	// it has taken over. Without the repair the app says "connected" and sends nothing for up to 45 seconds.
	const second = await app.device({ viewport: { width: 1100, height: 800 } });
	const later = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return Object.assign(promise, { resolve }); };
	const asked = later(), answered = later();
	let gap, cut;
	await second.route(/\/socket\.io\/.*transport=polling/, async (route) => {
		if (route.request().method() !== 'GET') return route.continue();
		const response = await route.fetch().catch(() => null);
		await gap;
		await (response ? route.fulfill({ response }) : route.abort()).catch(() => {});
	});
	await second.routeWebSocket(/\/socket\.io\//, (near) => {
		const far = near.connectToServer();
		if (cut) return; // only the first one breaks off
		near.onMessage((message) => { if (message === '2probe') asked.resolve(() => far.send(message)); else far.send(message); });
		far.onMessage((message) => { near.send(message); if (message === '3probe') answered.resolve(); });
		cut = () => { near.close(); far.close(); };
	});
	const change = await opened(second);
	const ask = await asked;
	gap = later();
	ask();
	await answered;
	await change.box.fill('the change breaks off');
	await change.box.press('Enter');
	await change.rows('the change breaks off').waitFor();
	cut();
	gap.resolve();
	await change.thereOnce('the change breaks off');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	peer?.disconnect();
	await app.stop();
}
