// The labels of a forum, Browse topics, scores, and an award that is earned and given. The server is a
// real, empty one. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const { api } = app;

/** A window wide enough for the list beside the thread, with both side panels open. */
const device = () => app.device({ viewport: { width: 2000, height: 1000 } });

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
	await post(threads, { title: 'A quiet one', body: 'Nobody has answered this yet.' }, owner);
	const page = await app.tab(await device(), owner);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	await page.locator('nav.channel-sidebar').getByText('sabi-forum', { exact: true }).first().click();
	const row = (title) => page.locator('.forum-post-row').filter({ hasText: title });
	await row('A quiet one').waitFor();
	const text = page.locator('.forum-composer-textarea');

	// ---- Labels: more than one on a thread, switches above the list, and Browse topics ----
	await page.getByRole('button', { name: 'New thread', exact: true }).click();
	await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Photo upload stops at 90%');
	await text.fill('Only on mobile data. At home it works.');
	const labels = page.getByRole('group', { name: 'Labels', exact: true });
	await labels.getByRole('button', { name: 'Bug', exact: true }).click();
	await labels.getByRole('textbox', { name: 'New label', exact: true }).fill('Phone');
	await app.picture(page, 'forum-new-thread-labels');
	// The label that still stands in the field goes along.
	await page.getByRole('button', { name: 'Post thread', exact: true }).click();
	await page.locator('.forum-article-title').filter({ hasText: 'Photo upload' }).waitFor();
	assert.deepEqual(await page.locator('.forum-article-kicker .forum-tag').allInnerTexts(), ['Bug', 'Phone']);
	const photo = (await api(threads, { token: owner.token, method: 'GET' })).body.threads.find((thread) => thread.title.startsWith('Photo')).post_id;
	await post(threads, { title: 'Bigger text on phones', body: 'Hard to read outside.', category: 'Idea', tags: ['Phone'] }, other);
	const bar = page.getByRole('group', { name: 'Show threads with these labels', exact: true });
	await bar.getByRole('button', { name: /^Phone 2$/ }).click();
	await row('A quiet one').waitFor({ state: 'detached' });
	assert.equal(await page.locator('.forum-post-row').count(), 2);
	await app.picture(page, 'forum-labels');
	await bar.getByRole('button', { name: /^Bug 1$/ }).click();
	await row('Bigger text').waitFor({ state: 'detached' });
	assert.equal(await page.locator('.forum-post-row').count(), 1, 'two labels show threads with both');
	await bar.getByRole('button', { name: /^All/ }).click();
	await row('A quiet one').waitFor();

	const browse = page.getByRole('button', { name: 'Browse topics', exact: true });
	await browse.click();
	await page.getByRole('button', { name: 'Edit labels', exact: true }).click();
	const phoneRow = page.locator('.forum-label-editor li').first();
	assert.equal(await phoneRow.locator('input').first().inputValue(), 'Phone', 'the most used label comes first');
	await phoneRow.locator('input').first().fill('Phones');
	await phoneRow.locator('input').nth(1).fill('What only happens on a phone.');
	await app.picture(page, 'forum-edit-labels');
	await page.getByRole('button', { name: 'Save labels', exact: true }).click();
	const tile = page.locator('.forum-tile').filter({ hasText: 'What only happens on a phone.' });
	await tile.getByText('2 threads', { exact: true }).waitFor();
	assert.deepEqual((await api(threads, { token: owner.token, method: 'GET' })).body.threads.find((thread) => thread.post_id === photo).tags, ['Phones'], 'a new name reaches the threads');
	await app.picture(page, 'forum-browse-topics');
	await tile.getByRole('button', { name: 'Photo upload stops at 90%', exact: false }).click();
	await page.locator('.forum-article-title').filter({ hasText: 'Photo upload' }).waitFor();

	// ---- A solution earns an award, which goes to a great post with a reason ----
	await post(`${threads}/${photo}/posts`, { body: 'Turn off battery saver, then try again.' }, other);
	const answer = page.locator('.forum-reply').filter({ hasText: 'battery saver' });
	await answer.getByRole('button', { name: /^Upvote/ }).click();
	await answer.getByRole('button', { name: 'Mark as solution', exact: true }).click();
	await answer.getByRole('button', { name: /: score 6, 0 awards/ }).click();
	await answer.getByText(/5 for each of 1 solution/).waitFor();
	await app.picture(page, 'forum-score');
	assert.equal(await page.getByRole('button', { name: 'Give award', exact: true }).count(), 0, 'who only asked has none to give');

	const giver = await app.tab(await device(), await api.signIn('mira_fixture'));
	await giver.locator('nav.channel-sidebar').getByText('sabi-forum', { exact: true }).first().click();
	await giver.getByText(/^You have 1 award to give/).waitFor();
	await giver.locator('.forum-post-row').filter({ hasText: 'A quiet one' }).locator('.forum-post-row-open').click();
	await giver.getByRole('button', { name: 'Give award', exact: true }).first().click();
	await giver.getByRole('textbox', { name: /^What is great about this post/ }).fill('Short, and it asks the right thing.');
	await app.picture(giver, 'forum-give-award');
	await giver.locator('.forum-award-form').getByRole('button', { name: 'Give award', exact: true }).click();
	await giver.locator('.forum-awards').getByText('Short, and it asks the right thing.', { exact: true }).waitFor();
	await giver.getByText(/^You have 1 award to give/).waitFor({ state: 'detached' });
	assert.equal(await giver.getByRole('button', { name: 'Give award', exact: true }).count(), 0, 'one award is given once');
	await giver.context().close();
	// It reaches the page of somebody else by itself.
	await row('A quiet one').getByText('1 award', { exact: true }).waitFor();
	await row('A quiet one').locator('.forum-post-row-open').click();
	await page.locator('.forum-awards').getByText('from mira_fixture', { exact: true }).waitFor();
	await app.picture(page, 'forum-award');

	// A phone, in every language: nothing is wider than the screen.
	await page.setViewportSize({ width: 390, height: 844 });
	for (const language of await app.languages(page)) {
		await app.setLanguage(page, language);
		await page.locator('.forum-back').click();
		await page.locator('.forum-labels').waitFor();
		const over = (selector) => page.locator(selector).first().evaluate((node) => node.scrollWidth - node.clientWidth);
		assert.ok(await over('.forum-post-list') <= 1, `labels, ${language}`);
		await app.picture(page, `forum-phone-${language}`);
		await page.locator('.forum-browse-open').click();
		await page.locator('.forum-tile').first().waitFor();
		assert.ok(await over('.forum-browse') <= 1, `topics, ${language}`);
		assert.ok(!/forum_(labels|awards)\./.test(await page.locator('.forum-channel').innerText()), `a word is missing in ${language}`);
		await app.picture(page, `forum-phone-topics-${language}`);
		await page.locator('.forum-back').click();
		await row('A quiet one').locator('.forum-post-row-open').click();
	}
	assert.deepEqual(errors, []);
	console.log('forum labels browser smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
