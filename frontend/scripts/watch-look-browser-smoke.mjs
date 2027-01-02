// Watch together: where it shows, that there is one player and not two, and that the page holds together in
// the middle, in the panel and on a phone. The same second for everybody is in watch-together-browser-smoke.mjs.
// With WABI_SMOKE_SCREENSHOTS it takes pictures in several themes on the way.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openDmConversation, openWorkspace } from './smoke-shell.mjs';
import { linkTo } from './made-up-youtube.mjs';
import { goTo, inParts, together, until, wait, watcher } from './watch-page.mjs';

const app = await startApp(chromium);
const THEMES = ['dark', 'light', 'riso', 'krathong'];
const theme = (page, id) => page.evaluate(async (id) => {
	const { applyTheme } = await import('/src/lib/theme/themeManager.ts');
	applyTheme((await import('/src/lib/theme/themes.ts')).getThemeById(id));
}, id);
const dock = (page, width) => page.evaluate(async (width) => (await import('/src/lib/layoutStore.ts')).layoutStore.rightPanelWidth.set(width), width);

/** What is wrong with how this view stands on the page; empty when nothing is. */
const faults = (view) => view.evaluate((root) => {
	const found = [];
	const seen = (node) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && node.getBoundingClientRect().width > 1;
	const at = (node) => node.getBoundingClientRect();
	const name = (node) => node.getAttribute('aria-label') || node.textContent.trim().slice(0, 30) || node.className;
	const outer = at(root);
	if (document.documentElement.scrollWidth > innerWidth) found.push('the page scrolls sideways');
	for (const node of [root, ...root.querySelectorAll('.watch-page, .watch-side, .watch-bar')]) if (node.scrollWidth > node.clientWidth + 1) found.push(`${node.className} scrolls sideways`);

	const video = root.querySelector('.watch-video');
	if (video) {
		const { width, height } = at(video);
		if (Math.abs(width / height - 16 / 9) > 0.02) found.push(`the video is ${width.toFixed()} x ${height.toFixed()}`);
	}
	const things = [...root.querySelectorAll('.watch-video, .watch-bar button, .watch-bar input, .watch-bar__time, .watch-word, .watch-vote, .watch-title, .watch-meta, .watch-faces, .watch-add input, .watch-add button, .watch-side > h3, .watch-queue__title, .watch-queue__acts button')].filter(seen);
	for (const [index, one] of things.entries()) {
		const a = at(one);
		if (a.left < outer.left - 1 || a.right > outer.right + 1) found.push(`${name(one)} sticks out`);
		for (const other of things.slice(index + 1)) {
			if (one.contains(other) || other.contains(one)) continue;
			const b = at(other);
			if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) found.push(`${name(one)} lies on ${name(other)}`);
		}
	}
	const middle = (node) => at(node).top + at(node).height / 2;
	const keys = [...root.querySelectorAll('.watch-bar__keys button')].filter(seen);
	if (keys.some((key) => Math.abs(middle(key) - middle(keys[0])) > 2)) found.push('the buttons stand in more than one row');
	const line = root.querySelector('.watch-bar__line');
	if (line && at(line).width < at(root.querySelector('.watch-bar')).width - 33) found.push('the line does not run over the whole width');
	if (line && at(line).bottom > at(keys[0]).top + 1) found.push('the line lies on the buttons');
	for (const form of root.querySelectorAll('.watch-add')) {
		const [field, button] = [form.querySelector('input'), form.querySelector('button')];
		if (Math.abs(middle(field) - middle(button)) > 2) found.push('the field and its button stand in two rows');
	}
	return found;
});
const holds = async (what, who) => assert.deepEqual(await faults(who.view), [], what);
const size = (who, selector) => who.view.locator(selector).boundingBox();
const beside = async (who) => (await size(who, '.watch-side')).x >= (await size(who, '.watch-video')).x + (await size(who, '.watch-video')).width;
const { part, allRight } = inParts(app);

try {
	const people = {};
	for (const name of ['mira', 'owen', 'nam', 'lea']) people[name] = await app.api.register(name);
	const room = async (name) => (await app.api('/channels', { token: people.mira.token, body: { name, channel_type: 'text' } })).body.id;
	const films = await room('film-night'), other = await room('elsewhere');
	const mira = await watcher(app, people.mira, { device: { viewport: { width: 1440, height: 900 } } });
	const owen = await watcher(app, people.owen);
	const nam = await watcher(app, people.nam);

	await part('the empty view', async () => {
		await mira.open(films);
		await holds('empty', mira);
		const block = await size(mira, '.w-empty'), whole = await mira.view.boundingBox();
		assert.ok(Math.abs(block.x + block.width / 2 - whole.x - whole.width / 2) < 3, 'in the middle from left to right');
		assert.ok(Math.abs(block.y + block.height / 2 - whole.y - whole.height / 2) < 12, 'and from top to bottom');
		for (const id of THEMES) { await theme(mira.page, id); await app.picture(mira.page, `empty-${id}`); }
		await theme(mira.page, 'dark');
		await mira.view.getByPlaceholder('Paste a YouTube link').fill('https://example.org/nothing');
		await mira.button('Start').click();
		await mira.view.getByText('That is not a link to a YouTube video.').waitFor();
		await holds('with a wrong link', mira);
		await mira.view.getByPlaceholder('Paste a YouTube link').fill(linkTo('nightwalk01'));
		await mira.button('Start').click();
		await until('it plays', async () => (await mira.state()) === 1);
	});

	await part('in the middle, at every width', async () => {
		for (const who of [owen, nam]) { await who.open(films); await app.picture(who.page, `join-${who.person.name}`); await who.button('Join').click(); }
		await mira.add('kitchen0003');
		await owen.add('mountains02');
		await nam.add('short000004');
		await until('three in the queue', async () => (await mira.view.locator('.watch-queue__row').count()) === 3);
		await until('their titles, and never an id', async () => /One pot.*Three days.*Twelve/s.test(await mira.view.locator('.watch-queue').innerText()));
		await together('at first', [mira, owen, nam]);
		for (const width of [1920, 1440, 1280, 1024, 900]) {
			await app.resize(mira.page, { width, height: 900 });
			await until(`nothing wrong at ${width}`, async () => !(await faults(mira.view)).length, 2_000).catch(() => holds(`at ${width}`, mira));
			const own = (await mira.view.boundingBox()).width;
			assert.equal(await beside(mira), own >= 960, `the queue at ${own} px of its own`);
			await app.picture(mira.page, `stage-${width}`);
		}
		// People was open until now, so the middle was narrow in a wide window. Without it there is room beside the video.
		await app.resize(mira.page, { width: 1440, height: 900 });
		await until('People is there', async () => (await mira.view.boundingBox()).width < 960);
		await until('the video over the whole width', async () => (await size(mira, '.watch-video')).width === (await mira.view.boundingBox()).width, 2_000);
		await mira.page.locator('.stub[data-panel-id="users"]').click();
		await until('it stands beside it', () => beside(mira));
		const edges = await Promise.all(['.watch-video', '.watch-bar__line', '.watch-title'].map(async (part) => Math.round((await size(mira, part)).x)));
		assert.ok(Math.max(...edges) - Math.min(...edges) <= 1, `the video, the line and the title begin at one edge: ${edges}`);
		for (const id of THEMES) {
			await theme(mira.page, id);
			await mira.view.locator('.watch-queue__row').first().hover();
			await wait(200);
			await holds(`in ${id}`, mira);
			await app.picture(mira.page, `stage-${id}`);
		}
		await theme(mira.page, 'dark');
	});

	await part('a vote, and the word of who controls it', async () => {
		await mira.control('By vote');
		await owen.button('Pause').click();
		await mira.view.getByText('owen wants to pause.').waitFor();
		await holds('with a question', mira);
		await app.picture(mira.page, 'vote');
		await mira.button('No').click();
		await until('two of three said no or it is open still', async () => (await mira.view.locator('.watch-vote').count()) <= 1);
		await nam.button('No').click();
		await until('the question is over', async () => !(await mira.view.locator('.watch-vote').count()));
		await mira.control('mira');
		await owen.view.getByText('mira controls it').waitFor();
		await holds('with no handle', owen);
		await app.picture(owen.page, 'controlled');
		await mira.control('Everybody');
		await owen.view.getByText('mira controls it').waitFor({ state: 'detached' });
	});

	await part('full screen, and subtitles', async () => {
		await mira.button('Full screen').click();
		await until('full screen', () => mira.page.evaluate(() => document.fullscreenElement?.className === 'watch-box'));
		await wait(400);
		const [video, bar] = [await size(mira, '.watch-video'), await size(mira, '.watch-bar')];
		assert.ok(Math.abs(video.width / video.height - 16 / 9) < 0.02, `${video.width} x ${video.height}`);
		assert.ok(bar.y >= video.y + video.height - 1 && bar.y + bar.height <= await mira.page.evaluate(() => innerHeight) + 1, 'the bar in sight, not on the video');
		await app.picture(mira.page, 'fullscreen');
		await mira.button('Leave full screen').click();
		await until('and back', () => mira.page.evaluate(() => !document.fullscreenElement));
		await mira.button('Subtitles').click();
		await until('a player with subtitles', () => mira.page.evaluate(() => window.__yt.players[0]?.frame.src.includes('cc_load_policy=1')));
		await together('with subtitles', [mira, owen]);
		assert.equal(await mira.frames(), 1);
		assert.equal(await mira.button('Subtitles').getAttribute('aria-pressed'), 'true');
	});

	await part('beside the chat: one player, and it stays', async () => {
		await mira.button('Beside the chat').click();
		await mira.page.locator('.composer:visible').first().waitFor();
		const panel = mira.page.locator('.right-panel [data-watch-view="panel"]');
		await panel.waitFor();
		await until('it plays in the panel', async () => (await mira.state()) === 1);
		assert.equal(await mira.frames(), 1, 'one player, not two');
		await until('still three people', async () => (await owen.view.locator('.watch-face').count()) === 3);
		for (const width of [744, 420, 300, 240]) {
			await dock(mira.page, width);
			await until(`nothing wrong in a panel of ${width}`, async () => !(await faults(mira.view)).length, 2_000).catch(() => holds(`in a panel of ${width}`, mira));
			await app.picture(mira.page, `panel-${width}`);
		}
		await dock(mira.page, 380);
		for (const id of THEMES) { await theme(mira.page, id); await wait(200); await app.picture(mira.page, `panel-${id}`); }
		await theme(mira.page, 'dark');
		const made = await mira.page.evaluate(() => window.__yt.made);
		await goTo(mira.page, other);
		await wait(1_800);
		assert.equal(await mira.state(), 1, 'it plays on while this person reads elsewhere');
		assert.equal(await mira.page.evaluate(() => window.__yt.made), made, 'the same player');
		// The middle belongs to the channel that is open, and there is nothing there.
		await openWorkspace(mira.page, { view: 'watch', label: 'Watch' });
		await mira.page.locator('[data-watch-view="stage"]').getByText('Nothing is playing').waitFor();
		assert.equal(await mira.frames(), 1);
		await goTo(mira.page, films);
		await openWorkspace(mira.page, { view: 'watch', label: 'Watch' });
		const stage = mira.page.locator('[data-watch-view="stage"]');
		await stage.getByText('It plays beside the chat').waitFor();
		await app.picture(mira.page, 'plays-beside');
		await stage.getByRole('button', { name: 'Bring it here' }).click();
		await until('in the middle, and only there', async () => (await stage.locator('iframe').count()) === 1 && (await mira.frames()) === 1);
		await until('the panel is gone', async () => !(await panel.isVisible()));
		await together('after moving', [mira, owen]);
		// Under another panel it has as much height as it needs.
		const people = mira.page.locator('.stub[data-panel-id="users"]');
		await people.click();
		await mira.button('Beside the chat').click();
		await panel.waitFor();
		await mira.page.locator('.right-panel .dock-section').nth(1).waitFor();
		await holds('under People', mira);
		await app.picture(mira.page, 'panel-with-people');
		await until('three people', async () => (await owen.view.locator('.watch-face').count()) === 3);
		// Closing it is leaving.
		await mira.page.locator('.stub[data-panel-id="watch"]').click();
		await until('two people', async () => (await owen.view.locator('.watch-face').count()) === 2, 6_000);
		assert.equal(await mira.frames(), 0);
		await people.click();
	});

	await part('a link in the chat, and the line above the messages', async () => {
		await goTo(mira.page, films);
		const line = mira.page.locator('[data-watch-notice]');
		await line.waitFor();
		const text = await line.locator('.watch-notice__text').innerText();
		assert.match(text, /is watching Night walk.*2 people/);
		const composer = mira.page.locator('.composer:visible textarea').first();
		await composer.fill(linkTo('mountains02'));
		await composer.press('Enter');
		const add = mira.page.getByRole('button', { name: 'Add to the queue' });
		await add.waitFor();
		await app.picture(mira.page, 'notice-and-link');
		await goTo(mira.page, other);
		await until('no line in another channel', async () => !(await line.count()));
		await mira.page.locator('.composer:visible textarea').first().fill(linkTo('kitchen0003'));
		await mira.page.locator('.composer:visible textarea').first().press('Enter');
		await mira.page.getByRole('button', { name: 'Watch together' }).click();
		await until('the link starts it', async () => (await mira.state()) === 1);
		assert.match(await mira.view.locator('.watch-title').innerText(), /^One pot, six people/);
		await holds('with a long title', mira);
	});

	await part('on a phone', async () => {
		const phone = await watcher(app, people.lea, { device: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } });
		await phone.open(films);
		await phone.button('Join').click();
		await until('it plays', async () => (await phone.state()) === 1);
		for (const width of [430, 390, 360, 320]) {
			await app.resize(phone.page, { width, height: 844 });
			await until(`nothing wrong at ${width}`, async () => !(await faults(phone.view)).length, 2_000).catch(() => holds(`on a phone of ${width}`, phone));
			await app.picture(phone.page, `phone-${width}`);
		}
		const small = await phone.view.locator('.watch-bar button, .watch-queue__acts button').evaluateAll((all) => all.map((one) => one.getBoundingClientRect()).filter(({ width, height }) => width && (width < 40 || height < 40)).length);
		assert.equal(small, 0, 'every button is as large as a finger');
		const acts = phone.view.locator('.watch-queue__acts').first();
		assert.equal(await acts.evaluate((node) => getComputedStyle(node).opacity), '1', 'a finger has no hover');
		assert.equal(await phone.button('Beside the chat').count(), 0, 'the panel would lie on the chat');
		await app.resize(phone.page, { width: 390, height: 844 });
		for (const id of THEMES) { await theme(phone.page, id); await wait(200); await app.picture(phone.page, `phone-${id}`); }
		await phone.context.close();
	});

	await part('not in private chats, and not with a server that never heard of it', async () => {
		const pair = [`user-${people.mira.id}`, `user-${people.owen.id}`].sort();
		await owen.page.evaluate(async (target) => (await import('/src/lib/socketConnection.ts')).getSocket().emit('create-dm', { targetUserId: target }), `user-${people.mira.id}`);
		const dm = `dm-${pair.join('-')}`;
		await until('the chat is there', () => owen.page.evaluate(async (dm) => {
			let all;
			(await import('/src/lib/channelStore.ts')).channels.subscribe((list) => (all = list))();
			return all.some((one) => one.id === dm);
		}, dm));
		/** What Ctrl K finds for "watch", where this person is. */
		const found = async (page) => {
			await page.keyboard.press('Control+k');
			await page.locator('[data-jump-palette] [role="combobox"]').fill('watch');
			await wait(400);
			const names = await page.locator('[data-jump-palette] [role="option"]').allInnerTexts();
			await page.keyboard.press('Escape');
			await page.locator('[data-jump-palette]').waitFor({ state: 'detached' });
			return names.filter((name) => /^Watch\b/.test(name.trim())).length;
		};
		await goTo(owen.page, films);
		assert.equal(await found(owen.page), 1, 'Ctrl K finds Watch in a channel');
		await openDmConversation(owen.page, dm);
		const composer = owen.page.locator('.composer:visible textarea').first();
		await composer.fill(linkTo('kitchen0003'));
		await composer.press('Enter');
		await owen.page.locator('.dm-conversation').getByRole('link', { name: /kitchen0003/ }).first().waitFor();
		await wait(500);
		for (const words of ['Watch together', 'Add to the queue']) assert.equal(await owen.page.locator('.dm-conversation').getByRole('button', { name: words }).count(), 0, `"${words}" in a private chat`);
		assert.equal(await owen.page.locator('[data-view="watch"]:visible').count(), 0, 'no Watch in a private chat');
		await owen.context.close();

		const older = await watcher(app, people.lea, { rewrite: (text) => text.replaceAll('"watchTogether":true', '"somethingElse":true') });
		await goTo(older.page, films);
		await older.page.getByRole('button', { name: 'Open in YouTube' }).or(older.page.getByText('youtube.com/watch').first()).first().waitFor();
		await wait(500);
		for (const words of ['Watch together', 'Add to the queue', 'Watch']) assert.equal(await older.page.getByRole('button', { name: words, exact: true }).count(), 0, `"${words}" with an older server`);
		assert.equal(await older.page.locator('[data-view="watch"]:visible, .stub[data-panel-id="watch"], [data-watch-notice]').count(), 0);
		assert.equal(await found(older.page), 0, 'nor with Ctrl K');
		assert.equal(older.line.count('watch-join'), 0);
	});

	allRight();
	console.log('watch-look: one player, and everything in its place');
} finally {
	await app.stop();
}
