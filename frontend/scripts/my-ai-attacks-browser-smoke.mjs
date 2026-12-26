// Attacks of an independent review on Settings › My AI, in the real app with an empty server of its own.
// Each states the right behaviour; one that fails proves a defect. All of them run, then the check
// ends with the list of those that failed. No real AI is called.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openSettings, runInPage } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api, server } = app;
const failures = [];
const done = async (answer, what) => {
	const { status, body } = await answer;
	assert.ok(status < 300, `${what}: ${status} ${JSON.stringify(body)}`);
	return body;
};
async function attack(name, run) {
	try { await run(); console.log(`held    ${name}`); }
	catch (error) { failures.push(name); console.log(`DEFECT  ${name}\n        ${String(error.message).split('\n').filter(Boolean).slice(0, 6).join('\n        ')}`); }
}

try {
	const owner = await api.register('garden_owner'), hana = await api.register('hana_fixture'), milo = await api.register('milo_fixture');
	const room = async (name, people) => {
		const { id } = await done(api('/channels', { token: owner.token, body: { name, channel_type: 'text' } }), name);
		for (const person of people) await done(api(`/channels/${id}/join`, { token: person.token, body: {} }), `join ${name}`);
		return id;
	};
	const beans = await room('beans', [hana, milo]);
	await room('shed', [hana]);
	await room('porch', [hana]);
	for (const person of [owner, hana, milo]) await done(api('/server-center/reception/complete', { token: person.token, body: {} }), 'welcomed');
	const aiOf = async (person, username) => {
		const { requestId } = await done(api('/bot/member-ai/request', { token: person.token, body: { username, note: `note of ${username}` } }), 'ask');
		return (await done(api('/bot/member-ai/approve', { token: owner.token, headers: { 'X-Stepup-Token': await api.stepup(owner.token) }, body: { requestId } }), 'approve')).botUserId;
	};
	const bot = await aiOf(hana, 'wren_fixture');
	const wake = (person, people, own = true) => done(api('/bot/member-ai/wake', { token: person.token, body: { botUserId: bot, myOtherAis: own, people, otherMembersAis: false } }), 'wake');
	const mineOf = async () => (await done(api('/bot/member-ai/mine', { token: hana.token, method: 'GET' }), 'mine')).requests[0];
	const setting = (key, body) => done(api(`/admin/policies/${key}`, { token: owner.token, body }), key);

	const page = await app.tab(await app.device({ viewport: { width: 1440, height: 1000 } }), hana);
	page.setDefaultTimeout(8000);
	await openSettings(page, 'My AI', { timeout: 90_000 });
	const mine = page.locator('.my-ai'), card = mine.locator('.ai');
	await card.getByRole('checkbox', { name: '#beans' }).waitFor({ timeout: 60_000 });
	const check = async () => { await mine.getByRole('button', { name: 'Check again' }).click(); await mine.getByText('This is up to date.').waitFor(); await page.waitForTimeout(400); };
	const ROUTE = '**/api/bot/member-ai/';

	await attack('changing one switch does not open again what the owner closed meanwhile', async () => {
		await wake(hana, true);
		await check();
		await wake(owner, false);
		await card.getByRole('switch', { name: 'My other AIs' }).click();
		await card.getByText('Saved.').waitFor();
		assert.equal((await mineOf()).wake.people, false, 'the member touched only "My other AIs"; "Other people in its rooms" is open again');
	});

	await attack('a room that was refused is still said when the next one worked', async () => {
		await check();
		await page.route(`${ROUTE}channel-access`, async (route) => {
			if (route.request().postDataJSON().channelId !== beans) return route.continue();
			await new Promise((resolve) => setTimeout(resolve, 300));
			await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ type: 'forbidden', error: 'You are muted in this channel.' }) });
		});
		await card.getByRole('checkbox', { name: '#beans' }).click();
		await card.getByRole('checkbox', { name: '#shed' }).click();
		await card.getByText('is now in #shed').waitFor();
		await page.waitForTimeout(500);
		await page.unroute(`${ROUTE}channel-access`);
		assert.match(await card.innerText(), /muted in this channel/, 'only the success of #shed is on screen');
	});

	await attack('an older list of rooms does not replace a newer one', async () => {
		let release, held = 0;
		const gate = new Promise((resolve) => { release = resolve; });
		await page.route(`${ROUTE}rooms?*`, async (route) => {
			const response = await route.fetch();
			if (held++ === 0) await gate;
			await route.fulfill({ response });
		});
		await check();
		const porch = card.getByRole('checkbox', { name: '#porch' });
		await porch.click();
		await card.getByText('is now in #porch').waitFor();
		await page.waitForTimeout(300);
		release();
		await page.waitForTimeout(600);
		await page.unroute(`${ROUTE}rooms?*`);
		assert.equal(await porch.isChecked(), true, 'the AI is in #porch and the page says it is not');
	});

	await attack('the last of several quick clicks on one room is what holds and what is shown', async () => {
		await check();
		const box = card.getByRole('checkbox', { name: '#shed' });
		const before = await box.isChecked();
		for (let i = 0; i < 5; i += 1) await box.click();
		await page.waitForTimeout(1500);
		const { rooms } = await done(api(`/bot/member-ai/rooms?botUserId=${bot}`, { token: hana.token, method: 'GET' }), 'rooms');
		assert.deepEqual([await box.isChecked(), rooms.find((entry) => entry.name === 'shed').here], [!before, !before]);
	});

	await attack('a slow list between two clicks does not turn the next click around', async () => {
		await check();
		await page.waitForTimeout(500);
		const box = card.getByRole('checkbox', { name: '#shed' });
		const before = await box.isChecked();
		await page.route(`${ROUTE}rooms?*`, async (route) => {
			const response = await route.fetch();
			await new Promise((resolve) => setTimeout(resolve, 500));
			await route.fulfill({ response });
		});
		await page.route(`${ROUTE}channel-access`, async (route) => {
			await new Promise((resolve) => setTimeout(resolve, 400));
			await route.continue();
		});
		await box.click();
		// The first is saved and its list is on its way when the second comes, and that list arrives before the third.
		await page.waitForTimeout(700);
		await box.click();
		await page.waitForTimeout(350);
		await box.click();
		await page.waitForTimeout(2500);
		await page.unroute(`${ROUTE}rooms?*`);
		await page.unroute(`${ROUTE}channel-access`);
		const { rooms } = await done(api(`/bot/member-ai/rooms?botUserId=${bot}`, { token: hana.token, method: 'GET' }), 'rooms');
		assert.deepEqual([await box.isChecked(), rooms.find((entry) => entry.name === 'shed').here], [!before, !before]);
	});

	await attack('while it is paused, looking at another AI app keeps the choice of apps', async () => {
		await done(api('/bot/member-ai/connect', { token: hana.token, body: { botUserId: bot, app: 'claude', origin: server.origin } }), 'address');
		await done(api('/bot/member-ai/pause', { token: hana.token, body: { botUserId: bot, paused: true } }), 'pause');
		await check();
		await card.getByRole('button', { name: 'Claude', exact: true }).click();
		await card.getByRole('button', { name: 'Codex', exact: true }).click();
		await page.waitForTimeout(300);
		assert.equal(await card.getByRole('button', { name: 'Claude', exact: true }).count(), 1, 'the row of apps is gone, and with it the way back to Claude’s address');
	});

	await attack('the member’s own pause is said while the owner has paused every AI', async () => {
		await setting('bots_paused', { paused: true });
		await check();
		assert.match(await card.locator('.state').innerText(), /by you|you paused/i, `it says only: ${await card.locator('.state').innerText()}`);
	});
	await attack('continuing does not promise that it works while the owner has paused every AI', async () => {
		await card.getByRole('button', { name: 'Let wren_fixture continue' }).click();
		const dialog = page.getByRole('alertdialog');
		await dialog.waitFor();
		const text = await dialog.innerText();
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached' });
		assert.doesNotMatch(text, /answers use up your AI account again/, text.replace(/\s+/g, ' '));
	});
	await done(api('/admin/policies/bots_paused', { token: owner.token, headers: { 'X-Stepup-Token': await api.stepup(owner.token) }, body: { paused: false } }), 'running again');
	await done(api('/bot/member-ai/pause', { token: hana.token, headers: { 'X-Stepup-Token': await api.stepup(hana.token) }, body: { botUserId: bot, paused: false } }), 'continue');

	await attack('signing out of another saved server does not end this page', async () => {
		await check();
		await runInPage(page, async () => (await import('/src/lib/authSession.ts')).clearAuthSession('http://127.0.0.1:9'));
		await page.waitForTimeout(300);
		assert.equal(await mine.getByText('Your sign-in has ended.').count(), 0, 'it says that the sign-in here has ended');
	});

	await attack('an answer for the old account never lands in the new one, and nothing stays busy', async () => {
		await check();
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const sent = [];
		page.on('request', (request) => { if (request.url().includes('/member-ai/')) sent.push([request.headers().authorization, request.method(), request.url()]); });
		await page.route(`${ROUTE}**`, async (route) => {
			if (route.request().headers().authorization !== `Bearer ${hana.token}`) return route.continue();
			const response = await route.fetch();
			await gate;
			await route.fulfill({ response }).catch(() => undefined);
		});
		await card.getByRole('switch', { name: 'Other people in its rooms' }).click();
		await mine.getByRole('button', { name: 'Check again' }).click();
		await page.waitForTimeout(300);
		const become = (person) => runInPage(page, async ({ person }) => {
			const auth = await import('/src/lib/authSession.ts'), { setRefreshToken } = await import('/src/lib/api/authRefresh.ts'), { currentUser } = await import('/src/lib/socket.ts');
			auth.setAuthToken(person.token, person.origin);
			setRefreshToken(person.refresh, person.origin);
			currentUser.update((user) => ({ ...user, dbUserId: person.id }));
		}, { person });
		const from = sent.length;
		await become(milo);
		await mine.getByRole('heading', { name: 'Ask for an AI' }).waitFor();
		release();
		await page.waitForTimeout(800);
		assert.equal(await mine.getByText('wren_fixture').count(), 0, 'Hana’s AI on Milo’s page');
		assert.deepEqual(sent.slice(from).filter(([who]) => who !== `Bearer ${milo.token}`), [], 'nothing more is sent for Hana');
		await page.unroute(`${ROUTE}**`);
		await become(hana);
		await card.getByRole('button', { name: 'Pause wren_fixture' }).waitFor();
		assert.equal(await card.getByRole('button', { name: 'Pause wren_fixture' }).getAttribute('aria-disabled'), 'false');
		assert.equal(await card.getByText('Saving…').count(), 0);
	});

	await attack('nothing but the address is in the page, and nothing in the browser', async () => {
		const [html, kept] = await page.evaluate(() => [document.querySelector('.my-ai').outerHTML, JSON.stringify([{ ...localStorage }, location.href])]);
		assert.ok(!html.includes(hana.token) && !kept.includes('/mcp/') && !kept.includes(app.password));
	});
	assert.deepEqual(failures, []);
	console.log('my-ai attacks: ok');
} finally {
	await app.stop();
}
