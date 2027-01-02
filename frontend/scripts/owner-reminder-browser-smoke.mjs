// What the owner of a place is told in the room, at desktop and phone width: recovery codes from the
// second day on, "Invite a friend" in the channel list, and, in somebody else's place, that the owner's
// own place is closed. Real app, an empty server of its own. For the last part the desktop app's answers
// are made up; the packaged app itself is not tried here.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures; without it none are kept.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

// An invitation only leads to an address others can reach: the browser takes this made-up one for the machine itself.
const app = await startApp(chromium, {}, ['--host-resolver-rules=MAP 192.168.77.7 127.0.0.1']);
const { api, server } = app;
const HOME = `http://192.168.77.7:${new URL(server.origin).port}`;
const desktop = { width: 1280, height: 900 }, phone = { width: 390, height: 844 };
const reminder = (page) => page.locator('.owner-reminder');
const invite = (page) => page.locator('.sb-invite').filter({ visible: true });
const inside = async (page, target, what) => {
	const box = await target.boundingBox(), size = page.viewportSize();
	const covered = await target.evaluate((node) => { const { left, right, top, height } = node.getBoundingClientRect(); return [left + 6, right - 6].some((x) => !node.contains(document.elementFromPoint(x, top + height / 2))); });
	assert.ok(!covered, `${what} lies on top`);
	assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= size.width + 1 && box.y + box.height <= size.height + 1, `${what} fits on the screen: ${JSON.stringify(box)}`);
};

try {
	const owner = await api.register('keeper_fixture'), member = await api.register('member_fixture');
	const codesKey = `wabi.owner.codes.v1:${encodeURIComponent(server.origin)}:${owner.id}`;
	const secondDay = (page) => page.evaluate((key) => localStorage.setItem(key, JSON.stringify({ since: Date.now() - 26 * 3_600_000, later: 0 })), codesKey);

	// ---- The first day asks nothing; the second does --------------------------------------------------
	const page = await app.tab(await app.device({ viewport: desktop }), owner);
	await page.waitForFunction((key) => localStorage.getItem(key), codesKey);
	await page.waitForTimeout(1500);
	assert.equal(await reminder(page).count(), 0, 'nothing is asked on the first day');
	await secondDay(page);
	await page.reload({ waitUntil: 'load' });
	await waitForAppShell(page);
	await reminder(page).getByText('You have no recovery codes yet').waitFor();
	await inside(page, reminder(page), 'the reminder');
	await app.picture(page, 'codes-desktop');

	// "In a week" keeps it away.
	await reminder(page).getByRole('button', { name: 'In a week' }).click();
	await reminder(page).waitFor({ state: 'detached' });
	await page.reload({ waitUntil: 'load' });
	await waitForAppShell(page);
	await page.waitForTimeout(1500);
	assert.equal(await reminder(page).count(), 0, 'a week of quiet');

	// Making them from there: the question for the password lies above the window, and the codes can't be closed by accident.
	await secondDay(page);
	await page.reload({ waitUntil: 'load' });
	await waitForAppShell(page);
	await reminder(page).getByRole('button', { name: 'Make recovery codes' }).click();
	const codes = page.getByRole('dialog', { name: 'Your recovery codes' });
	await codes.getByText('You have no recovery codes.').waitFor();
	// Looked and left: that is not "In a week".
	await page.keyboard.press('Escape');
	await codes.waitFor({ state: 'detached' });
	await reminder(page).getByRole('button', { name: 'Make recovery codes' }).click();
	await codes.getByRole('button', { name: 'Make recovery codes' }).click();
	const password = page.locator('input[type=password]').filter({ visible: true });
	await password.fill(app.password);
	await app.picture(page, 'codes-password');
	await password.press('Enter');
	await codes.locator('ol li').first().waitFor();
	assert.equal(await codes.locator('ol li').count(), 5);
	await app.picture(page, 'codes-made');
	await page.keyboard.press('Escape');
	await page.waitForTimeout(400);
	assert.ok(await codes.locator('ol li').first().isVisible(), 'codes that are not put away yet stay');
	await codes.getByRole('button', { name: 'I have put them away' }).click();
	await codes.getByText('You have 5 unused codes.').waitFor();
	await page.keyboard.press('Escape');
	await codes.waitFor({ state: 'detached' });
	await secondDay(page);
	await page.reload({ waitUntil: 'load' });
	await waitForAppShell(page);
	await page.waitForTimeout(2000);
	assert.equal(await reminder(page).count(), 0, 'whoever has codes is not asked');

	// ---- Invite a friend ------------------------------------------------------------------------------
	await invite(page).click();
	const window = page.getByRole('dialog', { name: 'Invite a friend' });
	// This address leads nobody in, and the window says so.
	await window.getByText('An invite link needs an https address', { exact: false }).waitFor();
	await app.picture(page, 'invite-desktop');
	await page.keyboard.press('Escape');
	await window.waitFor({ state: 'detached' });
	await page.context().close();

	// On an address of the home network, on a phone: one press makes the link.
	const pocket = await app.device({ viewport: phone });
	await pocket.addInitScript((origin) => sessionStorage.setItem('wabi.serverUrlSession', origin), HOME);
	const small = await app.tab(pocket, { ...owner, origin: HOME });
	await small.locator('.mobile-nav button, nav button').filter({ hasText: 'Channels', visible: true }).first().click();
	await invite(small).waitFor();
	await app.picture(small, 'invite-phone-list');
	await invite(small).click();
	const sheet = small.getByRole('dialog', { name: 'Invite a friend' });
	await sheet.getByRole('button', { name: 'Make the link', exact: true }).click();
	const ready = sheet.locator('#invite-result');
	await ready.waitFor();
	const link = await ready.inputValue();
	assert.match(link, new RegExp(`^${HOME.replaceAll('.', '\\.')}/join#.*[0-9a-f]{64}`));
	await ready.scrollIntoViewIfNeeded();
	await inside(small, ready, 'the invitation');
	assert.ok((await ready.boundingBox()).width > 180, 'the link is readable, not three letters of it');
	await app.picture(small, 'invite-phone');
	await small.context().close();

	// The friend opens that link on a phone, joins, and stands in the room: at home, not on another page.
	const friend = await (await app.device({ viewport: phone })).newPage();
	await friend.goto(link);
	await friend.locator('#new-name').fill('Mia');
	await friend.locator('#new-password').fill(app.password);
	await friend.getByRole('button', { name: 'Join', exact: true }).click();
	await friend.locator('.composer__input').waitFor({ timeout: 60_000 });
	assert.equal(friend.url(), `${HOME}/`);
	await app.picture(friend, 'friend-is-in');
	await friend.context().close();

	// ---- A member is told nothing, and can't invite ----------------------------------------------------
	const other = await app.tab(await app.device({ viewport: desktop }), member);
	await other.waitForTimeout(2000);
	assert.deepEqual([await reminder(other).count(), await invite(other).count()], [0, 0]);
	assert.equal(await other.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('wabi.owner.codes'))), false);
	await other.context().close();

	// ---- In somebody else's place: the own one is closed -------------------------------------------------
	const host = { running: false, ready: false, setupRequired: null, localUrl: 'http://127.0.0.1:43129', sharing: 'local', error: null, dataDirectory: '', logDirectory: '', backupIds: [], binaryAvailable: true, buildRevision: 'fixture', testBuild: true, communityName: 'Den', hasCommunity: true, serverId: 'own-place' };
	for (const [name, viewport, state, words] of [['closed', desktop, host, 'is closed'], ['alone', desktop, { ...host, running: true, ready: true }, 'Only you get into'], ['open', desktop, { ...host, running: true, ready: true, sharing: 'lan' }, null], ['closed-small', phone, host, 'is closed']]) {
		const context = await app.device({ viewport });
		await context.addInitScript(({ state, origin }) => {
			sessionStorage.setItem('wabi.serverUrlSession', origin);
			localStorage.setItem('wabi.host.shared.v1', JSON.stringify({ serverId: state.serverId, address: 'http://192.0.2.25:43129' }));
			globalThis.__TAURI_INTERNALS__ = {
				metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } }, transformCallback: () => 1, unregisterCallback: () => {},
				invoke: async (command) => {
					if (command === 'get_platform') return 'linux';
					if (command === 'host_status') return state;
					return null;
				}
			};
		}, { state, origin: server.origin });
		const away = await app.tab(context, member);
		if (!words) {
			await away.waitForTimeout(2500);
			assert.equal(await reminder(away).count(), 0, 'friends can get in: nothing to say');
		} else {
			await reminder(away).getByText(words, { exact: false }).waitFor();
			assert.match(await reminder(away).innerText(), /Den/);
			await inside(away, reminder(away), name);
			await app.picture(away, `own-${name}`);
			assert.equal(await reminder(away).getByRole('link', { name: 'Let them in again' }).getAttribute('href'), '/host#invite');
			await reminder(away).getByRole('button', { name: 'Not now' }).click();
			await reminder(away).waitFor({ state: 'detached' });
			await away.reload({ waitUntil: 'load' });
			await waitForAppShell(away);
			await away.waitForTimeout(1500);
			assert.equal(await reminder(away).count(), 0, 'not again until the app starts anew');
		}
		await context.close();
	}
	console.log('Owner reminders: codes on the second day, inviting, and a closed place of one\'s own passed.');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
