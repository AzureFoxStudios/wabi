#!/usr/bin/env node
// Phones: the picture picker, and sharing into Wabi and out to other apps, in the built web app at
// phone width. The app comes from the server binary itself, under a made-up host name that counts
// as secure: on localhost Wabi unregisters its service worker, which is what receives a share.
// A desktop browser has no share menu, so the form that Android's browser sends is sent from a
// page; and it has no share sheet, so navigator.share is a stand-in that notes what it was given.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { emptyServer } from './disposable-server.mjs';
import { apiOf } from './signed-in-page.mjs';
import { waitForState } from './office-state-wait.mjs';

const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const server = await emptyServer();
const api = apiOf(server.origin);
const port = new URL(server.origin).port;
const origin = `http://wabi.test:${port}`;
let browser;

const picture = async (page, name) => { if (pictures) await page.screenshot({ path: join(pictures, `phone-media-${name}.png`) }); };
const step = (words) => console.log(`ok: ${words}`);

/** The navigation Android's browser makes when Wabi is chosen in the share menu. */
async function shareInto(page, fields, files = []) {
	await Promise.all([
		page.waitForNavigation({ waitUntil: 'load' }),
		page.evaluate(({ fields, files }) => {
			const form = document.createElement('form');
			Object.assign(form, { method: 'POST', action: '/?wabiShare=1', enctype: 'multipart/form-data' });
			for (const [name, value] of Object.entries(fields)) {
				const input = document.createElement('textarea');
				Object.assign(input, { name, value });
				form.append(input);
			}
			const input = document.createElement('input');
			Object.assign(input, { type: 'file', name: 'files', multiple: true });
			const chosen = new DataTransfer();
			for (const { name, type, bytes } of files) chosen.items.add(new File([Uint8Array.from(bytes)], name, { type }));
			input.files = chosen.files;
			form.append(input);
			document.body.append(form);
			form.submit();
		}, { fields, files })
	]);
}
const kept = (page) => page.evaluate(() => new Promise((resolve, reject) => {
	const opening = indexedDB.open('wabi-shared-in', 1);
	opening.onupgradeneeded = () => opening.result.createObjectStore('items', { keyPath: 'id' });
	opening.onerror = () => reject(opening.error);
	opening.onsuccess = () => {
		const asked = opening.result.transaction('items').objectStore('items').count();
		asked.onsuccess = () => { opening.result.close(); resolve(asked.result); };
	};
}));
const messages = async (room, person) => {
	const { status, body } = await api(`/messages/${room}`, { token: person.token, method: 'GET' });
	assert.equal(status, 200, `history: ${JSON.stringify(body)}`);
	return body.messages;
};

/** A member meets Welcome first, the owner the first room: go to the room by the channel list. */
async function openRoom(page) {
	await page.getByRole('button', { name: 'Channels', exact: true }).last().click();
	await page.getByRole('button', { name: /holiday-pictures/ }).first().click();
	await page.locator('.composer:visible textarea').first().waitFor();
}

try {
	const keeper = await api.register('phone_keeper'); // the first account owns the server and meets its set-up
	assert.equal((await api('/admin/policies/auth_policy', { token: keeper.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);
	const room = (await api('/channels', { token: keeper.token, body: { name: 'holiday-pictures', channel_type: 'text' } })).body;
	assert.ok(room?.id, 'a text room to share into');
	room.name = 'holiday-pictures';
	const member = await api.register('phone_member');

	browser = await chromium.launch({
		headless: false,
		executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined,
		args: ['--host-resolver-rules=MAP wabi.test 127.0.0.1', `--unsafely-treat-insecure-origin-as-secure=${origin}`, '--no-proxy-server']
	});
	const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
	await context.addInitScript(() => {
		localStorage.setItem('notificationsEnabled', 'false');
		window.__shared = [];
		window.__shareAnswers = [];
		navigator.canShare = () => true;
		navigator.share = async (what) => {
			const answer = window.__shareAnswers.shift();
			if (answer) throw new DOMException(answer, answer);
			window.__shared.push({ keys: Object.keys(what), files: await Promise.all((what.files ?? []).map(async (file) => ({ name: file.name, type: file.type, size: file.size }))) });
		};
	});
	// Nothing but the server of this check is ever asked.
	await context.route((url) => !['wabi.test', '127.0.0.1'].includes(url.hostname) && url.protocol.startsWith('http'), (route) => route.abort());
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	const signIn = (person, where = page) => where.evaluate(({ person, origin }) => {
		const scope = encodeURIComponent(origin);
		for (const store of [sessionStorage, localStorage]) for (const key of Object.keys(store)) if (/auth_token|refresh_token/.test(key)) store.removeItem(key);
		if (!person) return;
		sessionStorage.setItem(`wabi_auth_token:${scope}`, person.token);
		sessionStorage.setItem(`wabi_refresh_token:${scope}`, person.refresh);
		localStorage.setItem(`wabi_username:${scope}`, person.name);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.id));
		localStorage.setItem('wabi_has_logged_in', 'true');
	}, { person, origin });

	await page.goto(origin, { waitUntil: 'load' });
	const cdp = await context.newCDPSession(page);
	const manifest = await cdp.send('Page.getAppManifest');
	assert.deepEqual(manifest.errors, [], 'the browser accepts the manifest');
	assert.ok(JSON.parse(manifest.data).share_target, 'the manifest offers sharing');
	await page.evaluate(() => navigator.serviceWorker.ready);
	await waitForState(page, () => Boolean(navigator.serviceWorker.controller));
	step('the installed app offers itself for sharing');

	// Signed out: it waits on this device.
	const dialog = page.getByRole('dialog', { name: 'Share to Wabi' });
	await shareInto(page, { title: 'A page', text: '/clear everything', url: 'https://example.org/a' }, [{ name: 'first.png', type: 'image/png', bytes: [...PNG] }, { name: 'second.html', type: 'text/html', bytes: [...Buffer.from('<script>window.__ran = 1</script>')] }]);
	await page.getByText('What you shared is waiting on this device. Sign in to go on.').waitFor();
	assert.equal(new URL(page.url()).search, '', 'the address is clean again');
	assert.equal(await kept(page), 1);
	await picture(page, 'waiting-for-sign-in');
	step('a share before the sign-in waits and says so');

	await signIn(member);
	await page.reload({ waitUntil: 'load' });
	await dialog.waitFor();
	const words = dialog.getByLabel('Shared text');
	assert.equal(await words.inputValue(), 'A page\n/clear everything\nhttps://example.org/a');
	assert.deepEqual(await dialog.locator('.staged-file__name').allInnerTexts(), ['first.png', 'second.html']);
	const go = dialog.getByRole('button', { name: 'Continue in room' });
	assert.equal(await go.isDisabled(), true, 'no room is chosen beforehand');
	const box = await dialog.boundingBox();
	assert.ok(box.x >= 0 && box.x + box.width <= 390, 'the dialog fits a phone');
	await picture(page, 'choose-room');
	await words.fill('/clear everything');
	await dialog.getByText(room.name, { exact: true }).click();
	await picture(page, 'room-chosen');
	const before = (await messages(room.id, keeper)).length;
	await go.click();
	await dialog.waitFor({ state: 'hidden' });
	const composer = page.locator('.composer:visible').first();
	await composer.locator('.staged-file__name').first().waitFor();
	assert.deepEqual(await composer.locator('.staged-file__name').allInnerTexts(), ['first.png', 'second.html']);
	assert.equal(await composer.locator('textarea').inputValue(), '> /clear everything', 'shared words are never a command');
	for (let turn = 0; turn < 40 && await kept(page); turn++) await page.waitForTimeout(50);
	assert.equal(await kept(page), 0, 'the message box holds it now');
	assert.equal((await messages(room.id, keeper)).length, before, 'nothing was sent by itself');
	assert.equal(await page.evaluate(() => window.__ran), undefined, 'nothing shared ever ran');
	await picture(page, 'in-the-message-box');
	step('after the sign-in: look, choose the room, and it lies unsent in that message box');

	await composer.getByRole('button', { name: 'Upload 2 files' }).click();
	await page.locator('.composer:visible .staged-file').first().waitFor({ state: 'detached' });
	let sent = [];
	for (let turn = 0; turn < 100 && sent.length === before - 0; turn++) { sent = await messages(room.id, keeper); if (sent.length === before) await page.waitForTimeout(100); }
	assert.equal(sent.length, before + 1, 'one message, sent by the person');
	step('the person sends it, once');

	// Cancel throws it away.
	await shareInto(page, { text: 'not this one' });
	await dialog.waitFor();
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await dialog.waitFor({ state: 'hidden' });
	for (let turn = 0; turn < 40 && await kept(page); turn++) await page.waitForTimeout(50);
	assert.equal(await kept(page), 0);
	await page.reload({ waitUntil: 'load' });
	await openRoom(page);
	assert.equal(await dialog.count(), 0, 'a cancelled share does not come back');
	step('cancel throws it away');

	// Without the service worker the server only gets asked for the page.
	await page.goto(`${origin}/?wabiShare=1`, { waitUntil: 'load' });
	await page.getByText('What you shared did not arrive or was kept too long. Please share it again.').waitFor();
	step('a lost share says so');

	// The attach sheet: pictures and videos first, any file, camera.
	const attach = page.locator('.composer:visible').getByRole('button', { name: 'Attach a file' });
	await openRoom(page);
	await attach.click();
	await picture(page, 'attach-sheet');
	const names = (await page.getByRole('menuitem').allInnerTexts()).map((name) => name.trim());
	assert.deepEqual(names.slice(0, 3), ['Photos and videos', 'Upload file', 'Take photo']);
	const pick = async (files) => {
		const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('menuitem', { name: 'Photos and videos' }).click()]);
		assert.equal(chooser.isMultiple(), true);
		assert.equal(await chooser.element().getAttribute('accept'), 'image/*,video/*');
		await chooser.setFiles(files);
	};
	const image = (name) => ({ name, mimeType: 'image/png', buffer: PNG });
	const video = (name) => ({ name, mimeType: 'video/mp4', buffer: Buffer.from('not a real film') });
	const staged = page.locator('.composer:visible .staged-file__name');
	await pick([]);
	assert.equal(await staged.count(), 0, 'closing the picker adds nothing');
	await attach.click();
	await pick([video('b.mp4'), image('z.png'), image('a.png')]);
	await staged.nth(2).waitFor();
	assert.deepEqual(await staged.allInnerTexts(), ['b.mp4', 'z.png', 'a.png'], 'the order they were picked in');
	await page.getByRole('button', { name: 'Remove z.png' }).click();
	await attach.click();
	await pick([...Array.from({ length: 8 }, (_, index) => image(`more-${index}.png`)), video('last.mp4')]);
	await page.getByText('A message takes 8 pictures. One picture was left out.').waitFor();
	assert.deepEqual(await staged.allInnerTexts(), ['b.mp4', 'a.png', ...Array.from({ length: 7 }, (_, index) => `more-${index}.png`), 'last.mp4']);
	await picture(page, 'picked');
	assert.equal((await messages(room.id, keeper)).length, before + 1, 'picking sends nothing');
	await page.locator('.composer:visible .staged-head__clear').click();
	assert.equal(await staged.count(), 0);
	step('pictures and videos: several, in order, removable, cancelled without a trace');

	// Out to another app, from the message menu.
	const openMenu = () => page.locator('.main-content').getByText('/clear everything').last().click({ button: 'right' });
	await openMenu();
	await page.getByRole('menuitem', { name: 'Share to another app' }).waitFor();
	await picture(page, 'message-menu');
	await page.getByRole('menuitem', { name: 'Share to another app' }).click();
	await page.getByRole('dialog').getByText('first.png').click();
	await waitForState(page, () => window.__shared.length === 1);
	assert.deepEqual(await page.evaluate(() => window.__shared.pop()), { keys: ['files'], files: [{ name: 'first.png', type: 'image/png', size: PNG.length }] }, 'the file itself, no address');

	// The browser wants a fresh press after the download.
	await page.evaluate(() => window.__shareAnswers.push('NotAllowedError'));
	await openMenu();
	await page.getByRole('menuitem', { name: 'Share to another app' }).click();
	await page.getByRole('dialog').getByText('first.png').click();
	await page.getByRole('button', { name: 'Share', exact: true }).click();
	await waitForState(page, () => window.__shared.length === 1);
	await page.evaluate(() => { window.__shared.length = 0; window.__shareAnswers.push('AbortError'); });
	await openMenu();
	await page.getByRole('menuitem', { name: 'Share to another app' }).click();
	await page.getByRole('dialog').getByText('first.png').click();
	await waitForState(page, () => window.__shareAnswers.length === 0);
	assert.equal(await page.evaluate(() => window.__shared.length), 0);
	step('a file goes out as itself; one more press when the browser wants it; closing the sheet is quiet');

	// Somebody else's share does not wait for the next person on this device.
	await shareInto(page, { text: 'from the member' });
	await dialog.waitFor();
	await page.keyboard.press('Control+Shift+O');
	for (let turn = 0; turn < 40 && await kept(page); turn++) await page.waitForTimeout(50);
	assert.equal(await kept(page), 0, 'a sign-out throws it away');
	step('a sign-out throws away what was not sent');

	// Seen by one account, then the session ends without a sign-out by hand: the next account does not get it.
	const next = await api.register('phone_next');
	await signIn(await api.signIn('phone_member'));
	await shareInto(page, { text: 'only the member knows' });
	await dialog.waitFor();
	await signIn(next);
	await page.reload({ waitUntil: 'load' });
	await page.getByText('What you shared did not arrive or was kept too long. Please share it again.').waitFor();
	assert.equal(await dialog.count(), 0, 'another account never sees it');
	for (let turn = 0; turn < 40 && await kept(page); turn++) await page.waitForTimeout(50);
	assert.equal(await kept(page), 0);
	step('what one account has seen is not shown to the next');

	// An encrypted private chat: the shared words arrive at the server as ciphertext only.
	const friend = await api.register('phone_friend');
	const friendContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
	const friendPage = await friendContext.newPage();
	await friendPage.goto(origin, { waitUntil: 'load' });
	await signIn(friend, friendPage);
	await friendPage.reload({ waitUntil: 'load' });
	const devices = async (person) => (await api('/e2ee/devices', { token: person.token, method: 'GET' })).body?.devices?.length ?? 0;
	for (let turn = 0; turn < 150 && !await devices(friend); turn++) await page.waitForTimeout(100);
	assert.ok(await devices(friend), 'the friend has an encryption key');
	const again = await api.signIn('phone_member');
	const socket = io(server.origin, { reconnection: false, transports: ['websocket'], auth: { token: again.token } });
	const dm = await new Promise((resolve, reject) => {
		setTimeout(() => reject(new Error('no private chat was made')), 15_000).unref();
		socket.on('connect', () => socket.emit('join', again.name));
		socket.once('init', () => socket.emit('create-dm', { targetUserId: `user-${friend.id}` }));
		socket.on('dm-created', resolve);
	});
	socket.close();
	await signIn(again);
	await shareInto(page, { text: 'only for my friend' }, [{ name: 'private.png', type: 'image/png', bytes: [...PNG] }]);
	await dialog.waitFor();
	await dialog.getByText('phone_friend', { exact: true }).click();
	await picture(page, 'private-chat');
	await go.click();
	const privateBox = page.locator('.composer:visible').first();
	await privateBox.locator('.privacy-badge[data-state="experimental-encryption"]').waitFor({ timeout: 30_000 });
	await privateBox.locator('.staged-file__name').getByText('private.png').waitFor();
	assert.equal(await privateBox.locator('textarea').inputValue(), 'only for my friend');
	await picture(page, 'private-message-box');
	await privateBox.getByRole('button', { name: 'Upload 1 file' }).click();
	let rows = [];
	for (let turn = 0; turn < 150 && !rows.length; turn++) { rows = await messages(dm.channelId, again); if (!rows.length) await page.waitForTimeout(100); }
	assert.equal(rows.length, 1);
	assert.match(rows[0].content, /^wabi-e2ee-v1:/);
	assert.doesNotMatch(JSON.stringify(rows), /only for my friend|private\.png/, 'neither the words nor the name in the clear');
	await friendContext.close();
	step('into a private chat it goes encrypted, like anything written there');

	// A guest: opening the app anew ends the visit, so the share waits for the next one, and then
	// only the rooms a guest may use are offered.
	await signIn(null);
	await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.startsWith('wabi')) localStorage.removeItem(key); sessionStorage.clear(); });
	await shareInto(page, { text: 'a guest shares' });
	await page.getByRole('button', { name: 'Continue as guest' }).click();
	await page.locator('.login-container input:visible').last().fill('phone_guest');
	await page.locator('.login-container input:visible').last().press('Enter');
	await dialog.waitFor();
	const offered = await dialog.getByRole('radio').count();
	const seen = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] .row__name')].map((name) => name.textContent));
	assert.ok(!seen.includes('phone_friend') && offered === seen.length, `a guest is offered ${seen}`);
	await picture(page, 'guest');
	step('a guest keeps the share through the sign-in and is offered only their own rooms');
	console.log('PASS: phone pictures and sharing');
} catch (error) {
	if (pictures) for (const page of browser?.contexts().flatMap((context) => context.pages()) ?? []) await picture(page, 'failed').catch(() => undefined);
	throw error;
} finally {
	await browser?.close();
	await server.stop();
}
