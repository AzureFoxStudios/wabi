// Every kind of thing in Wabi (src/lib/context-menu/things.ts) gets its own menu with the right mouse
// button, on the keyboard, with a long press and with its three dots, always the same one and in the
// same order. MENUS says what is in it: a new kind of thing is red here until it stands there.
// Real server, the app of this checkout. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { waitForState } from './office-state-wait.mjs';
import { pretendMap } from './pretend-map.mjs';
import { startApp } from './signed-in-page.mjs';
import { runInPage } from './smoke-shell.mjs';

const LANES = ['Move to:', 'Ideas', 'To do', 'In progress', 'Done'];
const MENUS = {
	file: ['Open', 'Open in a new tab', '-', 'Copy link', 'Download'],
	folder: ['Open', '-', 'Upload into this folder'],
	note: ['Open', 'Open in a new tab', '-', 'Copy text', 'Download', '-', 'Rename', 'Pin', 'Open a copy in Reader', '-', 'Move to Trash'],
	wiki_page: ['Open', 'Open in a new tab', '-', 'Copy link', 'Copy text', 'Share to a room…', '-', 'Edit', 'New subpage', 'Copy reference', '-', 'Delete page'],
	thread: ['Open', 'Open in a new tab', '-', 'Copy link', 'Share to a room…', '-', 'Change labels…', 'Copy reference', '-', 'Remove thread'],
	work: ['Open', 'Open in a new tab', '-', 'Copy link', 'Share to a room…', '-', 'Copy reference'],
	event: ['Open', 'Open in a new tab', '-', 'Copy text', '-', 'Delete event'],
	day: ['Open the day', 'Open in a new tab', '-', 'Add event'],
	task: ['Open', 'Open in a new tab', '-', 'Copy text', '-', 'Due date…', 'Assignee…', 'Priority…', '-', ...LANES, '-', 'Delete task'],
	card: ['Open', 'Open in a new tab', '-', 'Copy link', 'Copy text', '-', 'Claim this task', '-', ...LANES, '-', 'Archive'],
	project: ['Open', 'Open in a new tab', '-', 'Edit', 'Add sub-project', '-', 'Delete project…'],
	day_entry: ['Open', 'Open in a new tab', '-', 'Copy text', '-', 'Edit', '-', 'Delete entry'],
	picture: ['Open', '-', 'Copy picture', 'Download'],
	room: ['Open', 'Open in a new tab', 'Open in a window', '-', 'Copy link', '-', 'Unfollow', '-', 'Tell me about:', 'Silent', 'Mentions', 'All Posts', 'Priority'],
	document: ['Open', '-', 'Copy text'],
	album: ['Open album', '-', 'Add file', '-', 'Delete album'],
	office_file: ['Open', 'Open in a new tab'],
	sheet: ['Rename sheet', 'Move right', '-', 'Remove sheet'],
	cell: ['Cut', 'Copy', '-', 'Insert row above', 'Insert row below', 'Insert column left', 'Insert column right', '-', 'Merge cells', 'Fill down', 'Clear contents', '-', 'Delete row', 'Delete column'],
	chart: ['Swap rows and columns', '-', 'Another kind of chart:', 'Bar chart', 'Line chart', 'Pie chart', '-', 'Remove chart'],
	call_tile: ['Pin tile', 'View profile'],
	link: ['Open', '-', 'Copy link'],
	gif: ['Send', 'Open in a new tab', '-', 'Copy link'],
	emote: ['Use', '-', 'Add to favorites'],
	game: ['Open', '-', 'View on Steam', 'Join'],
	place: ['Open', 'Open in a new tab', '-', 'Copy link', 'Share to a room…', '-', 'Edit', 'Copy reference', '-', 'Delete'],
	spot: ['Open in a new tab', '-', 'Copy link', 'Put in chat', '-', 'Save for me', 'Measure from here', 'Home is here', 'Open in Google Maps', 'Open in OpenStreetMap'],
	spot_list: ['Open', '-', 'Put in chat', '-', 'Rename', '-', 'Delete list'],
	invitation: ['Show link and code', '-', 'Copy again', '-', 'Change…', '-', 'Take back']
};
const COLORS = ['Color:', 'No color', 'Theme color', 'Green', 'Amber', 'Red', 'Blue', 'Gray'];
/**
 * What the dots on top of an open thing give: the menu of the list without "Open", so nothing hangs on
 * a long press alone. A dialog changes the thing with its own fields, so there it only takes it elsewhere.
 */
const OPENED = {
	file: ['Open in a new tab', '-', 'Copy link', 'Download'],
	note: ['Open in a new tab', '-', 'Copy text', 'Download', '-', 'Rename', 'Pin', 'Add a drawing', 'Open a copy in Reader', '-', ...COLORS, '-', 'Move to Trash'],
	wiki_page: ['Open in a new tab', '-', 'Copy link', 'Copy text', 'Share to a room…', '-', 'Edit', 'New subpage', 'Copy reference', 'History', 'Copy citation', 'Reload pages', '-', 'Delete page'],
	thread: ['Open in a new tab', '-', 'Copy link', 'Share to a room…', '-', 'Change labels…', 'Copy reference', '-', 'Remove thread'],
	event: ['Open in a new tab', '-', 'Copy text'],
	day: ['Open in a new tab'],
	task: ['Open in a new tab', '-', 'Copy text'],
	card: ['Open in a new tab', '-', 'Copy link', 'Copy text'],
	project: ['Open in a new tab', '-', 'Edit', 'Add sub-project', '-', 'Delete project…'],
	day_entry: ['Open in a new tab', '-', 'Copy text', '-', 'Edit', '-', 'Delete entry'],
	document: ['Copy text']
};
/** Things with an address are real links, for the wheel button and Ctrl. */
const LINKS = ['file', 'wiki_page', 'room'];

process.env.VITE_GIPHY_API_KEY ??= 'nothing-real';
const app = await startApp(chromium);
const { api } = app;
const wrong = [];
const right = async (what, step) => {
	try { await step(); } catch (error) { wrong.push(what); console.error(`WRONG ${what}: ${error.message}`);
		const pages = app.browser.contexts().flatMap((context) => context.pages());
		for (const [index, page] of pages.entries()) await app.picture(page, `wrong-${what.replace(/\W+/g, '-')}-${index}`).catch(() => {});
	}
	// One red thing leaves no menu open over the next.
	for (const page of app.browser.contexts().flatMap((context) => context.pages())) if (await page.locator('[role=menu]').count()) await page.keyboard.press('Escape');
};

try {
	const owner = await api.register('owner_fixture');
	const room = async (name, channel_type) => {
		const { status, body } = await api('/channels', { token: owner.token, body: { name, channel_type } });
		assert.equal(status, 200, JSON.stringify(body));
		return body.id ?? body.channel_id;
	};
	const talk = await room('sabi-talk', 'text');
	const rooms = { wiki: await room('sabi-wiki', 'wiki'), forum: await room('sabi-forum', 'forum'), project: await room('sabi-project', 'planning'), lore: 'ch_9065', talk };
	const made = async (path, body) => { const answer = await api(path, { token: owner.token, body }); assert.ok(answer.status < 300, `${path} ${JSON.stringify(answer.body)}`); };
	await made('/albums', { scopeType: 'channel', scopeId: talk, name: 'Holiday' });
	await made(`/wiki/${rooms.wiki}/pages`, { title: 'Herons', body: 'They stand still.' });
	await made(`/wiki/${rooms.wiki}/pages`, { title: 'Storks', body: 'They clap.' });
	await made(`/forum/${rooms.forum}/threads`, { title: 'A quiet one', body: 'Nobody has answered this yet.' });
	await made(`/projects/${rooms.project}/tasks`, { operationId: randomUUID(), title: 'Paint the fence', status: 'todo', priority: 'medium' });

	const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
	async function open(device) {
		const page = await app.tab(device, owner);
		await page.route(/\/api\/addons\/lore\//, (route) => {
			const path = new URL(route.request().url()).pathname;
			if (path.endsWith('/my-access')) return route.fulfill({ json: { capabilities: ['lore.stage'] } });
			if (path.endsWith('/files')) return route.fulfill({ json: ['plan.md', 'pictures/heron.png'].map((name) => ({ path: name, size: 12, status: 'clean', etag: name })) });
			return route.fulfill({ json: { channel_id: 9065, repo_name: 'files', created_by: 1, created_at: 1, class: 'native' } });
		});
		await pretendMap(page);
		await page.route(/\/api\/url-preview/, (route) => route.fulfill({ json: { title: 'The grey heron', description: 'A bird', kind: 'article' } }));
		await page.route(/api\.giphy\.com/, (route) => route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: { data: [{ id: 'g1', title: 'A heron lands', images: { fixed_height: { url: 'https://media.giphy.com/g1.gif' }, fixed_height_small: { url: 'https://media.giphy.com/g1s.gif' } } }], meta: { status: 200, msg: 'OK', response_id: 'r1' }, pagination: { total_count: 1, count: 1, offset: 0 } } }));
		await page.route(/media\.giphy\.com/, (route) => route.fulfill({ body: picture, contentType: 'image/png' }));
		return page;
	}
	const show = async (page, kind) => {
		// Not awaited over the debugging link: that lost the answer in 6 of 16 runs.
		await runInPage(page, async ({ kind, rooms }) => { window.__shownAt = await (await import('/src/lib/context-menu/things.fixture.ts')).showThing(kind, rooms); }, { kind, rooms }, { timeout: 20_000 });
		const at = await page.evaluate(() => window.__shownAt);
		// A phone has the contents instead of the list beside the page.
		const thing = page.viewportSize().width < 600 && kind === 'wiki_page' ? page.locator('#things .wiki-contents-page').first() : page.locator(at).first();
		await thing.waitFor({ timeout: 20_000 });
		return thing;
	};
	/** The open menu as it reads from top to bottom: "-" for a line, "Name:" for a heading. */
	const menu = async (page) => {
		const open = page.locator('[role=menu]');
		await open.waitFor({ timeout: 4000 });
		await open.evaluate((node) => Promise.all(node.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {}))));
		return open.evaluate((node) => [...node.querySelectorAll('[role=separator]:not(.menu-head + *), .w-menu__kicker, .w-kicker, [role^=menuitem]')].map((row) => {
			if (row.getAttribute('role') === 'separator') return '-';
			const words = (row.querySelector('.w-menu__label') ?? row).textContent.trim();
			return row.matches('[role^=menuitem]') ? words : `${words}:`;
		}));
	};
	const close = async (page) => { await page.keyboard.press('Escape'); await page.locator('[role=menu]').waitFor({ state: 'detached', timeout: 4000 }); };
	/** A sheet on a phone may draw its lines another way: there only the entries count. */
	const entries = (rows) => rows.filter((row) => row !== '-' && !row.endsWith(':'));

	const kinds = await (async () => {
		const page = await open(await app.device({ deviceScaleFactor: 1 }));
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));
		const kinds = await page.evaluate(async () => [...(await import('/src/lib/context-menu/things.ts')).THING_KINDS]);
		assert.deepEqual(Object.keys(MENUS).sort(), [...kinds].sort(), 'every kind of thing stands in MENUS');

		for (const kind of kinds) await right(kind, async () => {
			const thing = await show(page, kind);
			const inner = thing.locator('[data-thing-link], button, a').first();
			// A thing around others is asked at its corner, where nothing else lies.
			const corner = ['day', 'day_entry'].includes(kind) ? { position: { x: 6, y: 6 } } : {};
			await thing.click({ button: 'right', ...corner });
			const rows = await menu(page);
			await app.picture(page, `right-click-${kind}`);
			await close(page);
			assert.deepEqual(rows, MENUS[kind], `${kind}, right button`);

			// A cell has no focus of its own: the table has it.
			const target = kind === 'cell' ? page.locator('#things .sheet-grid') : (await thing.evaluate((node) => node.tabIndex >= 0)) ? thing : inner;
			for (const key of ['ContextMenu', 'Shift+F10']) {
				await target.focus();
				await page.keyboard.press(key);
				assert.deepEqual(await menu(page), MENUS[kind], `${kind}, ${key}`);
				await close(page);
				assert.ok(await (kind === 'cell' ? target : thing).evaluate((node) => node.contains(document.activeElement)), `${kind}: the focus comes back from the menu`);
			}

			const dots = thing.locator('.thing-dots').first();
			if (await dots.count()) {
				await thing.hover();
				await dots.click();
				assert.deepEqual(await menu(page), MENUS[kind], `${kind}, three dots`);
				await close(page);
			}
			if (LINKS.includes(kind)) {
				const link = await thing.evaluate((node) => (node.matches('a[href]') ? node : node.querySelector('a[href][data-thing-link]'))?.href);
				assert.ok(link?.startsWith('http'), `${kind} is a real link`);
				assert.ok(!link.includes('/uploads/'), `${kind}: no link to a stored file`);
			}
		});

		// A head of the table is its whole row or column, and the menu has nothing about the other.
		await right('a row and a column of a sheet', async () => {
			await show(page, 'cell');
			for (const [head, rows] of [
				['th[data-head-row]', ['Cut', 'Copy', '-', 'Insert row above', 'Insert row below', '-', 'Clear contents', '-', 'Delete row']],
				['th[data-head-col]', ['Cut', 'Copy', '-', 'Insert column left', 'Insert column right', '-', 'Fill down', 'Clear contents', '-', 'Delete column']]
			]) {
				await page.locator(`#things ${head}`).nth(1).click({ button: 'right' });
				assert.deepEqual(await menu(page), rows, head);
				await close(page);
				// Several that are selected stay so, and there is only what goes for all of them.
				await page.locator(`#things ${head}`).nth(3).click({ modifiers: ['Shift'] });
				await page.locator(`#things ${head}`).nth(2).click({ button: 'right' });
				assert.deepEqual(await menu(page), head.includes('col') ? ['Cut', 'Copy', '-', 'Fill down', 'Clear contents'] : ['Cut', 'Copy', '-', 'Clear contents'], `several of ${head}`);
				await close(page);
			}
		});
		// Shift keeps the browser's own menu, and so does a text field.
		await right('the browser’s own menu', async () => {
			const thing = await show(page, 'wiki_page');
			await page.evaluate(() => { window.__own = 0; window.addEventListener('contextmenu', (event) => { if (!event.defaultPrevented) window.__own++; event.preventDefault(); }); });
			await thing.click({ button: 'right', modifiers: ['Shift'] });
			await page.locator('#things input[type=search]').click({ button: 'right' });
			assert.equal(await page.evaluate(() => window.__own), 2);
			assert.equal(await page.locator('[role=menu]').count(), 0);
		});
		// Ctrl and a click: a tab of its own, and the page here stays where it was.
		await right('a new tab', async () => {
			await show(page, 'wiki_page');
			const thing = page.locator('#things [role=treeitem][aria-selected=false]').first();
			const other = await thing.getAttribute('data-page-id');
			const goes = async (part, about, press) => {
				const seen = [];
				const note = (request) => { if (request.isNavigationRequest()) seen.push(request.url()); };
				page.context().on('request', note);
				const [tab] = await Promise.all([page.context().waitForEvent('page', { timeout: 10_000 }), part.click(press)]);
				const at = Date.now();
				while (!seen.some((address) => address.includes(about)) && !tab.url().includes(about) && Date.now() - at < 10_000) await page.waitForTimeout(100);
				const url = tab.url();
				page.context().off('request', note);
				await tab.close();
				assert.ok([url, ...seen].some((address) => address.includes(about)), `${about} with ${JSON.stringify(press)}: the tab went to ${url}, asked for ${seen}`);
			};
			await goes(thing.locator('a[data-thing-link]').first(), 'wabiNav=wiki_page', { modifiers: ['Control'] });
			await goes(thing.locator('a[data-thing-link]').first(), 'wabiNav=wiki_page', { button: 'middle' });
			assert.equal(await page.locator(`#things [data-page-id="${other}"]`).getAttribute('aria-selected'), 'false', 'the page here stays open');
			// A row that is no link itself, and the entry in the menu.
			const thread = await show(page, 'thread');
			await goes(thread.locator('[data-thing-link]').first(), `/c/${rooms.forum}?ref=forum_post`, { button: 'middle' });
			await goes(thread.locator('[data-thing-link]').first(), `/c/${rooms.forum}?ref=forum_post`, { modifiers: ['Control'] });
			await thread.click({ button: 'right' });
			await goes(page.getByRole('menuitem', { name: 'Open in a new tab' }), `/c/${rooms.forum}?ref=forum_post`, {});
			assert.equal(await page.locator('#things [data-forum-row]').count(), 1, 'the list still stands here');
		});
		// What takes a thing away for good asks first, and doing nothing keeps it. A note only goes to the
		// Trash, a spreadsheet takes back whatever goes, a list of spots comes back with Undo; for a place the map around the list asks.
		for (const kind of kinds.filter((kind) => /^(?:Delete|Remove|Archive)/.test(MENUS[kind].at(-1)) && !['place', 'spot_list', 'sheet', 'cell', 'chart'].includes(kind))) await right(`${kind}: the question before it goes`, async () => {
			const thing = await show(page, kind);
			await thing.click({ button: 'right', ...(kind === 'day_entry' ? { position: { x: 6, y: 6 } } : {}) });
			await page.getByRole('menuitem', { name: MENUS[kind].at(-1), exact: true }).click();
			const question = page.getByRole('alertdialog').or(page.getByRole('dialog')).first();
			await question.waitFor({ timeout: 4000 });
			await page.keyboard.press('Escape');
			await question.waitFor({ state: 'detached' });
			assert.equal(await thing.count(), 1);
		});
		await right('Space on a link that opens the thing', async () => {
			const thing = await show(page, 'file');
			await thing.locator('a[data-thing-link]').first().focus();
			await page.keyboard.press('Space');
			await page.locator('#things [data-thing=file] a[aria-current=true]').waitFor();
		});
		assert.deepEqual(errors, [], 'errors on the page');
		await page.context().close();
		return kinds;
	})();

	// The picker in the message box lies in the browser's top layer, over everything with a z-index.
	await right('an emote in the message box', async () => {
		const page = await open(await app.device({ deviceScaleFactor: 1 }));
		await page.goto(`${app.address}/?wabiNav=channel&channelId=${talk}`);
		await page.getByRole('button', { name: 'Add emoji' }).first().click();
		await page.locator('.composer .emoji-picker .emoji-btn').nth(3).click({ button: 'right' });
		assert.deepEqual(await menu(page), MENUS.emote);
		await app.picture(page, 'right-click-in-the-picker');
		assert.ok(await page.locator('[role=menu]').evaluate((node) => {
			const { left, top, width, height } = node.getBoundingClientRect();
			return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
		}), 'nothing lies over the menu');
		await page.getByRole('menuitem', { name: 'Add to favorites' }).click();
		await page.locator('[role=menu]').waitFor({ state: 'detached' });
		assert.ok(await page.locator('.composer .emoji-picker').isVisible(), 'the picker stays open');
		await page.context().close();
	});

	// Forum files and pictures of reviews are kept as `/uploads/…`, without their server. Last on this
	// server with a mouse: from here on every file needs a signed link.
	await right('a download where files need a signed link', async () => {
		const form = new FormData();
		form.append('file', new Blob([picture], { type: 'image/png' }), 'heron.png');
		const kept = await fetch(`${app.server.origin}/api/upload`, { method: 'POST', headers: { Authorization: `Bearer ${owner.token}` }, body: form }).then((answer) => answer.json());
		const path = new URL(kept.fileUrl, app.server.origin).pathname;
		assert.match(path, /^\/uploads\/.+\.png$/);
		const { status, body } = await api('/admin/policies/upload_links', { token: owner.token, headers: { 'x-stepup-token': await api.stepup(owner.token) }, body: { plainLinksWork: false } });
		assert.equal(status, 200, JSON.stringify(body));
		assert.ok(!(await fetch(`${app.server.origin}${path}`)).ok, 'the plain address is closed');
		const page = await open(await app.device({ deviceScaleFactor: 1 }));
		const [file] = await Promise.all([
			page.waitForEvent('download', { timeout: 15_000 }),
			page.evaluate(async (path) => (await import('/src/lib/context-menu/thingActs.ts')).downloadStored('A heron', path), path)
		]);
		assert.equal(file.suggestedFilename(), 'A heron.png');
		assert.deepEqual(await readFile(await file.path()), picture);
		await page.context().close();
	});

	// An older iPhone has no popovers, and its `closest` throws at a selector it doesn't know.
	await right('a browser without popovers', async () => {
		const context = await app.device({ deviceScaleFactor: 1 });
		await context.addInitScript(() => {
			delete HTMLElement.prototype.showPopover;
			const closest = Element.prototype.closest;
			Element.prototype.closest = function (selector) {
				if (selector.includes(':popover-open')) throw new SyntaxError(`${selector} is not a valid selector`);
				return closest.call(this, selector);
			};
		});
		const page = await open(context);
		await (await show(page, 'link')).click({ button: 'right' });
		assert.deepEqual(await menu(page), MENUS.link);
		await context.close();
	});

	// Addresses: a card for whoever is in the room; notes and the Planner only in the browser that has them.
	await right('addresses of cards, notes and dates', async () => {
		const { body: { tasks: [card] } } = await api(`/projects/${rooms.project}/tasks`, { token: owner.token, method: 'GET' });
		const context = await app.device({ deviceScaleFactor: 1 });
		const page = await open(context);
		const said = (tab, words) => tab.getByText(words).first().waitFor({ timeout: 20_000 });
		const at = async (ref, room = '') => { await page.goto(`${app.address}/c/${room}?ref=${encodeURIComponent(ref)}`); return page; };
		const dialog = page.getByRole('dialog').first();
		await at(`project_card:${card.taskId}`, rooms.project);
		await dialog.waitFor({ timeout: 20_000 });
		assert.ok(await dialog.evaluate((node) => node.textContent.includes('Paint the fence') || [...node.querySelectorAll('input, textarea')].some((field) => field.value === 'Paint the fence')), 'the card opens');
		await at('project_card:gone', rooms.project);
		await said(page, 'That card isn’t on the board any more.');
		assert.equal(await dialog.count(), 0);

		// What a menu opens in a tab is the thing itself, in the same browser.
		await page.goto(app.address);
		for (const [kind, shows] of [['note', 'Shopping'], ['task', 'Water the plants'], ['event', 'Dentist'], ['day', 'Add Event'], ['project', 'Garden'], ['day_entry', 'Rain']]) {
			const thing = await show(page, kind);
			await page.evaluate(() => { window.open = (address) => { window.__asked = address; return null; }; });
			await thing.click({ button: 'right', ...(['day', 'day_entry'].includes(kind) ? { position: { x: 6, y: 6 } } : {}) });
			await page.getByRole('menuitem', { name: 'Open in a new tab' }).click();
			const asked = new URL(await page.evaluate(() => window.__asked));
			assert.match(asked.searchParams.get('ref'), new RegExp(`^${kind === 'day_entry' ? 'journal' : kind}:`));
			const tab = await app.tab(context, owner, { at: `${app.address}${asked.pathname}${asked.search}` });
			await tab.waitForFunction((shows) => [...document.querySelectorAll('[role=dialog], .main-content')]
				.some((part) => part.textContent.includes(shows) || [...part.querySelectorAll('input, textarea')].some((field) => field.value === shows)), shows, { timeout: 20_000 });
			if (['task', 'event', 'day'].includes(kind)) await tab.getByRole('dialog').first().waitFor();
			// Their lists name them too: it is the one thing that has to be open.
			if (kind === 'project') assert.equal(await tab.evaluate(() => localStorage.getItem('businessHubSelectedProject')), asked.searchParams.get('ref').slice('project:'.length));
			if (kind === 'day_entry') await tab.locator('.jr-day__more').waitFor();
			await app.picture(tab, `address-${kind}`);
			if (kind === 'task') {
				// One tab saves, the other has it without a reload, and can then save too.
				const change = (where, title) => where.evaluate(async (title) => {
					const store = await import('/src/lib/business/store.ts');
					let id; store.todos.subscribe((all) => { id = all[0].id; })();
					store.updateTodo(id, { title });
				}, title);
				const has = (where, title) => waitForState(where, async (title) => {
					const store = await import('/src/lib/business/store.ts');
					let now; store.todos.subscribe((all) => { now = all[0].title; })();
					return now === title;
				}, title, { timeout: 5000 });
				await page.evaluate(() => document.activeElement?.blur());
				await tab.keyboard.press('Escape');
				await tab.getByRole('dialog').first().waitFor({ state: 'detached' });
				await change(tab, 'Water the ferns');
				await has(page, 'Water the ferns');
				await tab.evaluate(() => document.activeElement?.blur());
				await change(page, 'Water the plants');
				await has(tab, 'Water the plants');
				// A form that is open holds the old words: what the other tab saves waits until it is closed.
				await thing.click({ button: 'right' });
				await page.getByRole('menuitem', { name: 'Open', exact: true }).click();
				await dialog.waitFor();
				await change(tab, 'Water the moss');
				await page.waitForTimeout(2500);
				assert.equal(await page.evaluate(async () => {
					const store = await import('/src/lib/business/store.ts');
					let now; store.todos.subscribe((all) => { now = all[0].title; })();
					return now;
				}), 'Water the plants', 'nothing changes under an open form');
				await page.keyboard.press('Escape');
				await dialog.waitFor({ state: 'detached' });
				await has(page, 'Water the moss');
				await change(page, 'Water the plants');
			}
			await tab.close();
		}
		const gone = 'This link opens nothing here.';
		for (const ref of ['note:nobody-has-it', 'task:nobody-has-it', 'event:nobody-has-it']) { await at(ref); await said(page, gone); }

		// Somebody else: the note that exists and the one that doesn't say the same, and so do the rooms.
		const note = await page.evaluate(async () => {
			const [{ captureNotebookOwner }, { LocalNotebook }] = await Promise.all([import('/src/lib/notes/scope.ts'), import('/src/lib/notes/db.ts')]);
			return (await new LocalNotebook(await captureNotebookOwner()).list())[0].id;
		});
		const other = await app.tab(await app.device({ deviceScaleFactor: 1 }), await api.register('other_fixture'));
		for (const id of [note, 'nobody-has-it']) { await other.goto(`${app.address}/c/?ref=note%3A${id}`); await said(other, gone); }
		assert.equal(await other.getByText('Shopping').count(), 0);
		for (const [room, id] of [['ch_nowhere', card.taskId], ['ch_nowhere', 'gone']]) { await other.goto(`${app.address}/c/${room}?ref=project_card%3A${id}`); await said(other, 'You cannot open the room this link points to.'); }
		await other.context().close();
		await context.close();
	});

	const phone = await open(await app.device({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true }));
	const touch = await phone.context().newCDPSession(phone);
	const hold = async (x, y) => {
		await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
		await phone.waitForTimeout(700);
		await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
	};
	// Two fingers zoom: one lands after the other, and no menu comes, not even after they have left.
	await right('two fingers on a phone', async () => {
		const box = await (await show(phone, 'picture')).boundingBox();
		const first = { x: box.x + 10, y: box.y + 10, id: 1 }, second = { x: box.x + 30, y: box.y + 30, id: 2 };
		await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first] });
		await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first, second] });
		await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		await phone.waitForTimeout(800);
		assert.equal(await phone.locator('[role=menu]').count(), 0);
	});
	for (const kind of kinds) await right(`${kind} on a phone`, async () => {
		const thing = await show(phone, kind);
		await thing.scrollIntoViewIfNeeded();
		const box = await thing.boundingBox();
		if (['day', 'day_entry'].includes(kind)) await hold(box.x + 6, box.y + 6);
		// Over the top of the map lies its search field.
		else if (kind === 'spot') await hold(box.x + box.width / 2, box.y + box.height / 2);
		else await hold(box.x + Math.min(box.width / 2, 90), box.y + Math.min(box.height / 2, 24));
		const rows = entries(await menu(phone));
		await phone.waitForTimeout(350);
		assert.equal(await phone.locator('[role=menu]').count(), 1, 'letting go neither closes the menu nor opens the thing');
		await app.picture(phone, `right-click-phone-${kind}`);
		// A phone has one window, so nothing opens in a second one.
		assert.deepEqual(rows.filter((row) => row !== 'Share…'), entries(MENUS[kind]).filter((row) => row !== 'Open in a window'));
		await close(phone);
	});
	const wide = await open(await app.device({ deviceScaleFactor: 1 }));
	for (const [where, page] of [['a computer', wide], ['a phone', phone]]) for (const [kind, rows] of Object.entries(OPENED)) await right(`an open ${kind} on ${where}`, async () => {
		const thing = await show(page, kind);
		await thing.scrollIntoViewIfNeeded();
		if (['day', 'day_entry'].includes(kind)) await thing.click({ button: 'right', position: { x: 6, y: 6 } });
		else await thing.click({ button: 'right' });
		await page.getByRole('menuitem', { name: MENUS[kind][0], exact: true }).click();
		await page.locator('[role=menu]').waitFor({ state: 'detached' });
		const dots = page.locator(['event', 'day', 'task', 'card'].includes(kind) ? '[role=dialog] .w-dialog__head .thing-dots'
			: kind === 'thread' ? '#things [aria-label="Thread actions"]' : '#things .thing-dots:not(.thing-dots--over)').first();
		await dots.waitFor({ timeout: 10_000 });
		await app.picture(page, `opened-${page === phone ? 'phone-' : ''}${kind}`);
		await dots.click();
		const seen = await menu(page);
		await app.picture(page, `opened-${page === phone ? 'phone-' : ''}${kind}-menu`);
		if (page === phone) assert.deepEqual(entries(seen).filter((row) => row !== 'Share…'), entries(rows));
		else assert.deepEqual(seen, rows);
		await close(page);
		assert.ok(await dots.evaluate((node) => node === document.activeElement), 'the focus comes back to the dots');
		if (await page.getByRole('dialog').count()) { await page.keyboard.press('Escape'); await page.getByRole('dialog').first().waitFor({ state: 'detached' }); }
	});
	await wide.context().close();
	// A link card in a message: one press opens one menu, and beside the card the message still gets it.
	await right('a thing in something else with a long press', async () => {
		const box = await (await show(phone, 'link')).boundingBox();
		await phone.evaluate(async () => {
			window.__around = 0;
			(await import('/src/lib/actions/longpress.ts')).longpress(document.querySelector('#things'), { onLongPress: () => { window.__around++; } });
		});
		await hold(box.x + 60, box.y + 20);
		await menu(phone);
		assert.equal(await phone.evaluate(() => window.__around), 0);
		await close(phone);
		await hold(box.x + 60, box.y + box.height + 80);
		assert.equal(await phone.evaluate(() => window.__around), 1);
	});

	// A finger marks words with a long press: what somebody wrote keeps that.
	await right('written words under a finger', async () => {
		await show(phone, 'day_entry');
		const words = await phone.locator('#things .jr-prose').first().boundingBox();
		await hold(words.x + 20, words.y + words.height / 2);
		assert.equal(await phone.locator('[role=menu]').count(), 0);
		assert.equal(await phone.locator('#things .jr-prose').first().evaluate((node) => getComputedStyle(node).userSelect), 'text');
	});

	assert.deepEqual(wrong, []);
	console.log(`right click browser smoke passed: ${kinds.length} kinds of things`);
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
