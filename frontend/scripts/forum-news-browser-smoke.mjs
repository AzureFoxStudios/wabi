// Notifications by folder, search and right-click, and a forum that shows what comes in: replies slide
// in, the list counts them, and Ctrl+Enter posts. Then its labels, Browse topics, scores and awards. The browser's push service is stood in for; the
// server is a real, empty one. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openSettings } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api } = app;

/** A device that holds a push subscription (or none), and a note of every post that slid in. */
async function device({ push = true, ...options } = {}) {
	const pair = createECDH('prime256v1');
	pair.generateKeys();
	const sub = { endpoint: `https://push.invalid/${randomBytes(6).toString('hex')}`, keys: { p256dh: pair.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } };
	const context = await app.device({ serviceWorkers: 'block', ...options });
	await context.addInitScript(({ sub, push }) => {
		window.slidIn = [];
		document.addEventListener('animationstart', (event) => { if (event.animationName === 'forum-arrive') window.slidIn.push(event.target.textContent); });
		const subscription = push ? { endpoint: sub.endpoint, toJSON: () => sub, unsubscribe: async () => true } : null;
		const registration = { pushManager: { getSubscription: async () => subscription, subscribe: async () => subscription }, addEventListener() {}, update: async () => {} };
		Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(registration), getRegistration: async () => registration, getRegistrations: async () => [registration], register: async () => registration, addEventListener() {}, removeEventListener() {}, controller: null } });
		window.PushManager = function PushManager() {};
		Object.defineProperty(Notification, 'permission', { configurable: true, get: () => 'granted' });
		Notification.requestPermission = async () => 'granted';
	}, { sub, push });
	return context;
}

try {
	const owner = await api.register('owner_fixture');
	assert.equal((await api('/admin/policies/auth_policy', { token: owner.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);
	const other = await api.register('mira_fixture');
	const make = async (name, channel_type, parent_id) => {
		const { status, body } = await api('/channels', { token: owner.token, body: { name, channel_type, parent_id } });
		assert.equal(status, 200, `${name}: ${JSON.stringify(body)}`);
		return body.id ?? body.channel_id;
	};
	const folder = await make('Sabi', 'category');
	const rooms = { sabi: await make('sabi', 'text', folder), forum: await make('sabi-forum', 'forum', folder), gallery: await make('sabi-gallery', 'gallery', folder) };
	const kitchen = await make('Kitchen', 'category');
	for (const name of ['dishes', 'groceries', 'recipes']) await make(name, 'text', kitchen);
	const enabled = async (person = owner) => (await api('/push/channels', { token: person.token, method: 'GET' })).body.enabled.sort();
	const every = Object.values(rooms).sort();

	// ---- Settings: folders, one switch each, and a search ----
	const context = await device();
	const page = await app.tab(context, owner);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await openSettings(page, 'Notifications');
	await page.getByRole('button', { name: /^Channels that alert you/ }).click();
	const list = settings.locator('.notif-channels');
	const whole = settings.getByRole('switch', { name: 'Every channel in Sabi', exact: true });
	await whole.waitFor();
	assert.equal(await whole.getAttribute('aria-checked'), 'false', 'everything starts off');
	await list.scrollIntoViewIfNeeded();
	await app.picture(page, 'notifications-folders');
	await whole.click();
	await whole.and(settings.locator('[aria-checked=true]')).waitFor();
	assert.deepEqual(await enabled(), every, 'one press switches the folder, and nothing else');
	// One room off again: the folder is no longer all on, and one press completes it.
	await settings.getByRole('switch', { name: 'sabi-gallery', exact: true }).click();
	await list.getByText('2 of 3', { exact: true }).waitFor();
	assert.equal(await whole.getAttribute('aria-checked'), 'false');

	const find = settings.getByRole('searchbox', { name: 'Find a channel or folder', exact: true });
	await find.fill('SABI forum');
	await list.getByText('dishes', { exact: true }).waitFor({ state: 'detached' });
	assert.equal(await list.getByRole('switch').count(), 1, 'a folder that is not shown whole has no switch of its own');
	await app.picture(page, 'notifications-search');
	await find.fill('kitchen');
	await settings.getByRole('switch', { name: 'Every channel in Kitchen', exact: true }).waitFor();
	await find.fill('nowhere');
	await list.getByText('No channel or folder has that in its name.', { exact: true }).waitFor();
	await find.fill('');
	for (const [width, height] of [[390, 844], [320, 740]]) {
		await page.setViewportSize({ width, height });
		for (const language of await app.languages(page)) {
			await app.setLanguage(page, language);
			await page.waitForTimeout(150);
			const box = await list.evaluate((node) => ({ over: node.scrollWidth - node.clientWidth, text: node.parentElement.textContent }));
			assert.ok(box.over <= 1 && !/notif\./.test(box.text), `${width}px ${language}: ${JSON.stringify(box)}`);
			if (width === 390) { await list.scrollIntoViewIfNeeded(); await app.picture(page, `notifications-phone-${language}`); }
		}
		await app.setLanguage(page, 'en');
	}
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.keyboard.press('Escape');
	await settings.waitFor({ state: 'detached' });

	// ---- Right-click: a room, and a whole folder ----
	const sidebar = page.locator('nav.channel-sidebar');
	const menu = page.getByRole('menu').last();
	const rightClick = async (name) => { await sidebar.getByText(name, { exact: true }).first().click({ button: 'right' }); await menu.waitFor(); };
	await rightClick('sabi-gallery');
	const notify = menu.getByRole('menuitemcheckbox', { name: /^Notify me of new messages/ });
	await notify.and(page.locator('[aria-checked=false]:not([aria-disabled=true])')).waitFor();
	await app.picture(page, 'right-click-room');
	await notify.click();
	await page.getByText('Notifications are on for sabi-gallery.', { exact: true }).waitFor();
	assert.deepEqual(await enabled(), every);
	await rightClick('Sabi');
	const notifyFolder = menu.getByRole('menuitemcheckbox', { name: /^Notify me of this whole folder/ });
	await notifyFolder.and(page.locator('[aria-checked=true]')).waitFor();
	await app.picture(page, 'right-click-folder');
	await notifyFolder.click();
	await page.getByText('Notifications are off for Sabi.', { exact: true }).waitFor();
	assert.deepEqual(await enabled(), []);
	// Follow has a sign of its own, and says that it makes no sound.
	await rightClick('sabi');
	const follow = menu.getByRole('menuitemcheckbox', { name: /^Follow channel/ });
	await follow.getByText('without a sound').waitFor();
	const drawing = (row) => row.locator('svg').first().innerHTML();
	assert.notEqual(await drawing(follow), await drawing(notify), 'Follow and notifications look the same');
	await page.keyboard.press('Escape');
	await menu.waitFor({ state: 'hidden' });
	assert.deepEqual(await enabled(other), [], 'nobody else was changed');

	// Switched on where nothing would ring: it says so.
	const quiet = await app.tab(await device({ push: false }), await api.signIn('mira_fixture'));
	await quiet.locator('nav.channel-sidebar').getByText('dishes', { exact: true }).first().click({ button: 'right' });
	await quiet.getByRole('menuitemcheckbox', { name: /^Notify me of new messages/ }).and(quiet.locator(':not([aria-disabled=true])')).click();
	await quiet.getByText("Notifications are on for dishes. This device doesn't get them yet: turn on Notifications in Settings.", { exact: true }).waitFor();
	await quiet.context().close();

	// ---- The forum, wide enough for the list beside the thread ----
	await page.setViewportSize({ width: 1600, height: 900 });
	const threads = `/forum/${rooms.forum}/threads`;
	const post = async (path, body, person) => {
		const answer = await api(path, { token: person.token, body });
		assert.equal(answer.status, 200, JSON.stringify(answer.body));
		return answer.body.post_id;
	};
	assert.equal((await api(`/channels/${rooms.forum}/join`, { token: other.token })).status, 200);
	const busy = await post(threads, { title: 'How should bills look?', body: 'Two companies, one counter.' }, owner);
	await post(threads, { title: 'A quiet one', body: 'Nobody has answered this yet.' }, owner);
	for (const body of ['Name first, then the total.', 'And the date.']) await post(`${threads}/${busy}/posts`, { body }, other);
	await sidebar.getByText('sabi-forum', { exact: true }).first().click();
	const row = (title) => page.locator('.forum-post-row').filter({ hasText: title });
	await row('How should bills look?').getByText('2 replies', { exact: true }).waitFor();
	await row('A quiet one').getByText('0 replies', { exact: true }).waitFor();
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
	const phoneRow = page.locator('.forum-label-editor li').filter({ has: page.locator('input').first() }).nth(0);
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
	await app.setLanguage(page, 'en');
	await page.setViewportSize({ width: 1600, height: 900 });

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
