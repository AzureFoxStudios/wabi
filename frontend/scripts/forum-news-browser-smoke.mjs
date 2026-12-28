// A forum that shows what comes in: replies and threads slide in, the list counts replies, and Ctrl+Enter
// posts. The server is a real, empty one. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const { api } = app;

/** A window wide enough for the list beside the thread, with both side panels open, which notes every post that slid in. */
async function device() {
	const context = await app.device({ viewport: { width: 2000, height: 1000 } });
	await context.addInitScript(() => {
		window.slidIn = [];
		document.addEventListener('animationstart', (event) => { if (event.animationName === 'forum-arrive') window.slidIn.push(event.target.textContent); });
	});
	return context;
}

try {
	const owner = await api.register('owner_fixture');
	assert.equal((await api('/admin/policies/auth_policy', { token: owner.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);
	const other = await api.register('mira_fixture');
	const made = await api('/channels', { token: owner.token, body: { name: 'sabi-forum', channel_type: 'forum' } });
	assert.equal(made.status, 200, JSON.stringify(made.body));
	const forum = made.body.id ?? made.body.channel_id;
	const threads = `/forum/${forum}/threads`;
	const post = async (path, body, person) => {
		const answer = await api(path, { token: person.token, body });
		assert.equal(answer.status, 200, JSON.stringify(answer.body));
		return answer.body.post_id;
	};
	assert.equal((await api(`/channels/${forum}/join`, { token: other.token })).status, 200);
	const page = await app.tab(await device(), owner);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	const busy = await post(threads, { title: 'How should bills look?', body: 'Two companies, one counter.' }, owner);
	await post(threads, { title: 'A quiet one', body: 'Nobody has answered this yet.' }, owner);
	for (const body of ['Name first, then the total.', 'And the date.']) await post(`${threads}/${busy}/posts`, { body }, other);
	await page.locator('nav.channel-sidebar').getByText('sabi-forum', { exact: true }).first().click();
	const row = (title) => page.locator('.forum-post-row').filter({ hasText: title });
	await row('How should bills look?').getByText('2 replies', { exact: true }).waitFor();
	await row('A quiet one').getByText('No replies', { exact: true }).waitFor();
	await row('How should bills look?').locator('.forum-post-row-open').click();
	await page.locator('.forum-reply').nth(1).waitFor();
	const slidIn = () => page.evaluate(() => window.slidIn);
	assert.deepEqual(await slidIn(), [], 'what was there when the thread opened slid in');

	await post(`${threads}/${busy}/posts`, { body: 'This one came in while you were reading.' }, other);
	await page.locator('.forum-reply.is-arriving').filter({ hasText: 'This one came in' }).waitFor();
	await app.picture(page, 'forum-reply-arrives');
	await row('How should bills look?').getByText('3 replies', { exact: true }).waitFor();
	await post(threads, { title: 'A new thread', body: 'It came in too.' }, other);
	await row('A new thread').waitFor();
	await page.waitForFunction(() => window.slidIn.length === 2);
	await page.locator('.is-arriving').first().waitFor({ state: 'detached' });

	// The keys are named on screen, and they post.
	await page.locator('.forum-reply-open').click();
	const text = page.locator('.forum-composer-textarea');
	await text.fill('Posted with the keyboard.');
	assert.match(await page.locator('.forum-keys-hint').innerText(), /^Ctrl Enter\s+to post$/);
	await app.picture(page, 'forum-ctrl-enter');
	await text.press('Control+Enter');
	await page.locator('.forum-reply').filter({ hasText: 'Posted with the keyboard.' }).waitFor();
	await row('How should bills look?').getByText('4 replies', { exact: true }).waitFor();
	await page.getByRole('button', { name: 'New thread', exact: true }).click();
	await text.fill('The body of a thread that is posted from its title.');
	await page.getByRole('textbox', { name: 'Title', exact: true }).fill('From the title');
	await page.getByRole('textbox', { name: 'Title', exact: true }).press('Control+Enter');
	await page.locator('.forum-article-title').filter({ hasText: 'From the title' }).waitFor();
	assert.equal(await page.locator('.forum-post-row').filter({ hasText: 'From the title' }).count(), 1, 'posted twice');

	// Less motion: it is there at once, without a tint that lingers.
	await row('A quiet one').locator('.forum-post-row-open').click();
	await page.emulateMedia({ reducedMotion: 'reduce' });
	const quietThread = (await api(threads, { token: owner.token, method: 'GET' })).body.threads.find((thread) => thread.title === 'A quiet one').post_id;
	await page.locator('.forum-article-title').filter({ hasText: 'A quiet one' }).waitFor();
	await page.waitForTimeout(500);
	await post(`${threads}/${quietThread}/posts`, { body: 'Without motion.' }, other);
	const still = page.locator('.forum-reply').filter({ hasText: 'Without motion.' });
	await still.waitFor();
	await page.waitForTimeout(100);
	assert.equal(await still.evaluate((node) => node.classList.contains('is-arriving')), false);
	assert.deepEqual(errors, []);
	console.log('forum news browser smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
