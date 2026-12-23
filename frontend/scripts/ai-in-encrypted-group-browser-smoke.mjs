// A private group with an AI account in it, in the real app with an empty server and made-up accounts.
// Nothing is encrypted by itself: the person first reads that the AI stays a member without a key, in
// every language at desktop and phone width. Afterwards a line says so, the people read each other, and
// the server refuses the AI. The second group was server-readable first, where a dialog asks.
// No real AI takes part: its program is a few requests with its key.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { waitForState } from './office-state-wait.mjs';
import { startApp } from './signed-in-page.mjs';
import { openDmConversation } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api, server } = app;
const WIDE = { width: 1440, height: 900 }, PHONE = { width: 390, height: 844 };
const ok = (what) => console.log(`ok  ${what}`);
async function done(answer, what) {
	const { status, body } = await answer;
	assert.ok(status < 300, `${what}: ${status} ${JSON.stringify(body)}`);
	return body;
}

/** In every language and at both widths: nothing sticks out, nothing is cut off, no key shows. */
async function everywhere(page, part, name) {
	for (const size of [WIDE, PHONE]) {
		await page.setViewportSize(size);
		for (const language of await app.languages(page)) {
			await app.setLanguage(page, language);
			await part.waitFor();
			await page.waitForTimeout(150);
			const seen = await part.evaluate((node) => ({
				out: [node, ...node.querySelectorAll('*')].filter((child) => child.getClientRects().length && (child.getBoundingClientRect().right > innerWidth + 1 || child.getBoundingClientRect().left < -1)).map((child) => child.outerHTML.slice(0, 120)),
				cut: node.scrollHeight > node.clientHeight + 2 && getComputedStyle(node).overflow === 'hidden',
				text: node.innerText
			}));
			assert.deepEqual([seen.out, seen.cut], [[], false], `${name} at ${size.width}px in ${language}`);
			assert.match(seen.text, /helper_fixture/, `${name} names the AI in ${language}`);
			assert.doesNotMatch(seen.text, /\bdmconv\.|\{\w+\}|end-to-end/, `${name} in ${language}`);
			await app.picture(page, `${name}-${size.width}-${language}`);
		}
	}
	await app.setLanguage(page, 'en');
	await page.setViewportSize(WIDE);
}

try {
	const anna = await api.register('anna_fixture'), ben = await api.register('ben_fixture');
	for (const person of [anna, ben]) await done(api('/server-center/reception/complete', { token: person.token, body: {} }), 'welcomed');
	const made = await done(api('/bot/create', { token: anna.token, headers: { 'X-Stepup-Token': await api.stepup(anna.token) }, body: { username: 'helper_fixture' } }), 'the AI account');
	const ai = { id: made.botUserId, header: { Authorization: `Bot ${made.botToken}` } };
	const status = (person, group) => done(api(`/e2ee/channels/${group}`, { token: person.token, method: 'GET' }), 'room status');
	/** The AI answers `call`, a message in which a person named it. */
	const says = (group, call) => api('/bot/send-message', { headers: ai.header, body: { channel_id: group, content: 'Here I am.', replyTo: call } });
	const refusedForEncryption = async (answer) => { const { status, body } = await answer; assert.equal(status, 400); assert.match(body.error, /encryption is pending or enabled/); };

	const annaPage = await app.tab(await app.device({ viewport: WIDE }), anna);
	const errors = [];
	annaPage.on('pageerror', (error) => errors.push(error.message));
	/** A group of both people and the AI, made over Anna's own connection. */
	const makeGroup = (name) => annaPage.evaluate(async ({ name, userIds, requestId }) => {
		const { socket } = await import('/src/lib/socket.ts');
		let current; socket.subscribe((value) => { current = value; })();
		return await new Promise((resolve, reject) => {
			current.on('group-operation-result', function answer(result) {
				if (result.requestId !== requestId) return;
				current.off('group-operation-result', answer);
				if (result.ok) resolve(result.channelId); else reject(new Error(JSON.stringify(result)));
			});
			current.emit('create-group', { requestId, groupName: name, userIds });
		});
	}, { name, userIds: [`user-${ben.id}`, `user-${ai.id}`], requestId: randomUUID() });

	// ── A new group ─────────────────────────────────────────────────────────
	const group = await makeGroup('Beans');
	await openDmConversation(annaPage, group);
	const gate = annaPage.locator('.dm-conversation .dm-gate');
	await annaPage.locator('.dm-gate[data-gate="pending"]').getByText('Waiting for ben_fixture.').waitFor();
	ok('while a person has no device yet, the group waits for that person and not for the AI');

	// An app that opens makes its person's device.
	const benPage = await app.tab(await app.device({ viewport: PHONE }), ben);
	benPage.on('pageerror', (error) => errors.push(error.message));
	await openDmConversation(benPage, group);
	for (const page of [annaPage, benPage]) await page.locator('.dm-gate[data-gate="without-ai"]').waitFor();
	assert.match(await gate.innerText(), /AI accounts here: helper_fixture[\s\S]*get no key[\s\S]*cannot be turned off again/);
	assert.deepEqual(await gate.getByRole('button').allInnerTexts(), ['Turn on experimental encryption', 'Send server-readable']);
	assert.equal(await annaPage.locator('.dm-conversation textarea').count(), 0, 'nothing can be sent before the choice');
	// Both apps look again on their own; neither turns it on.
	await annaPage.reload();
	await openDmConversation(annaPage, group);
	await annaPage.waitForTimeout(3000);
	assert.equal((await status(anna, group)).enabled, false);
	await everywhere(annaPage, gate, '1-before');
	ok('nothing is encrypted by itself: both people read what it does to the AI, and choose');

	await gate.getByRole('button', { name: 'Turn on experimental encryption' }).focus();
	await annaPage.keyboard.press('Enter');
	const line = annaPage.locator('.dm-ai-without-key');
	await line.getByText('AI accounts here: helper_fixture. They have no key, so they cannot read encrypted messages or post here.').waitFor();
	const on = await status(ben, group);
	assert.deepEqual([on.enabled, on.aiAccountUserIds, on.memberUserIds.includes(ai.id), on.devices.some((device) => device.userId === ai.id)], [true, [ai.id], true, false]);
	await everywhere(annaPage, line, '2-after');
	await benPage.locator('.dm-ai-without-key').waitFor();
	ok('afterwards both people see that the AI has no key; it is still listed as a member');

	const box = annaPage.locator('.dm-conversation textarea').first();
	await box.fill('Shall we plant on Friday?');
	await box.press('Enter');
	await benPage.locator('.dm-conversation').getByText('Shall we plant on Friday?').waitFor();
	const read = await done(fetch(`${server.origin}/api/messages/${group}`, { headers: ai.header }).then(async (answer) => ({ status: answer.status, body: await answer.json() })), 'the AI asks for the messages');
	assert.doesNotMatch(JSON.stringify(read), /Friday/);
	const own = await done(fetch(`${server.origin}/api/e2ee/channels/${group}`, { headers: ai.header }).then(async (answer) => ({ status: answer.status, body: await answer.json() })), 'the AI asks for a key');
	assert.deepEqual(own.keyEnvelopes, []);
	await refusedForEncryption(says(group, read.messages?.at(-1)?.id ?? read.at(-1).id));
	assert.doesNotMatch(await benPage.locator('.dm-conversation').innerText(), /Here I am/);
	ok('the people read each other; the AI gets the envelope without a key, and may not post');

	// ── A group that was server-readable first ──────────────────────────────
	const older = await makeGroup('Peas');
	for (const page of [annaPage, benPage]) {
		await openDmConversation(page, older).catch(async () => { await page.reload(); await openDmConversation(page, older); });
		await page.locator('.dm-gate').getByRole('button', { name: 'Send server-readable' }).click();
		await page.locator('.dm-conversation textarea').first().waitFor();
	}
	const call = (await done(api('/messages', { token: anna.token, body: { channel_id: older, content: '@helper_fixture are you there?' } }), 'Anna calls the AI')).id;
	assert.equal((await done(says(older, call), 'the AI answers while the group is readable')) !== null, true);
	await annaPage.locator('.dm-header-encrypt').click();
	const dialog = annaPage.getByRole('alertdialog').or(annaPage.getByRole('dialog')).filter({ hasText: 'without the AI accounts?' });
	await dialog.getByText('AI accounts here: helper_fixture.').waitFor();
	await app.picture(annaPage, '3-dialog-1440');
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await dialog.waitFor({ state: 'detached' });
	assert.equal((await status(anna, older)).enabled, false);
	await annaPage.locator('.dm-header-encrypt').click();
	await dialog.getByRole('button', { name: 'Turn on experimental encryption' }).click();
	await line.waitFor();
	await waitForState(annaPage, async (id) => (await (await import('/src/lib/e2ee.ts')).getE2eeRoomStatus(id, false)).enabled === true, older);
	await refusedForEncryption(says(older, call));
	ok('in a server-readable group a dialog says it first; cancelling changes nothing');

	assert.deepEqual(errors, []);
	console.log('An AI account in an encrypted group: said before and after, no key, no post, and never decided by the app itself.');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
