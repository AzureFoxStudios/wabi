// A project's header is one row: its name, its pages, then search, settings and the arrow for the room's bar.
// On a computer nothing wraps, nothing lies over anything else and no page is cut off, in every language,
// with a long name, with larger text and beside the panel: where it gets tight, Project tools and Resources become one
// "More", and pages that still do not fit go into it. New data about the same project does not shut an open menu.
// On a phone the pages scroll, and "More" stays in sight. Opened from another room there, the project wears its
// name and changes to the next one. A tap on the name says what the project is about, and Discussion says who reads it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { view } from './project-view.mjs';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, WORKSPACES } from './smoke-shell.mjs';

const ABOUT = 'Everything for the stall on Saturday', READERS = 'Everyone in this project can read these messages.';
const LONG = 'Autumn market with stalls, permits and everything for the opening weekend';
const app = await startApp(chromium);
const errors = [], wrong = [];
try {
	const mina = await app.api.register('Mina');
	const make = async (name, channel_type, description) => {
		const { status, body } = await app.api('/channels', { token: mina.token, body: { name, channel_type, description } });
		assert.equal(status, 200, `${name}: ${status} ${JSON.stringify(body)}`);
		return body.channelId ?? body.channel_id ?? body.id ?? body.channel?.channelId ?? body.channel?.id;
	};
	const room = await make('Market stall', 'planning', ABOUT);
	await make(LONG, 'planning');
	await make('Stall website', 'lore');
	for (const title of ['Order paper bags', 'Paint the sign']) await app.api(`/projects/${room}/tasks`, { token: mina.token, body: { operationId: randomUUID(), title, status: 'todo', priority: 'medium' } });

	/** What the header looks like: its rows, what is cut off and what lies over something else. */
	const look = (page) => page.locator('.project-mast').evaluate((mast) => {
		const box = (node) => node.getBoundingClientRect();
		const strip = mast.querySelector('.project-tabs');
		const pages = [...strip.querySelectorAll('button')], tools = [...mast.querySelectorAll('.search-project, .project-tools button')];
		const name = mast.querySelector('.project-name__text');
		const parts = [name, ...pages, ...tools].filter(Boolean);
		const label = (node) => node.getAttribute('aria-label') ?? node.textContent.trim();
		return {
			height: Math.round(box(mast).height), stage: Math.round(box(mast).width), name: name && name.clientWidth, whole: name && name.scrollWidth,
			scrolls: strip.scrollWidth - strip.clientWidth, folded: strip.classList.contains('folded'), menus: pages.filter((node) => node.matches('.view-group')).map(label),
			last: Math.round(box(strip).right - box(pages.at(-1)).right),
			tall: parts.filter((node) => node.getClientRects().length > 1 || box(node).height > box(mast).height).map(label),
			outside: [name, ...tools].filter(Boolean).filter((node) => box(node).right > box(mast).right || box(node).left < box(mast).left).map(label),
			over: parts.slice(1).filter((node, n) => box(node).left < box(parts[n]).right - 1).map(label),
			page: document.documentElement.scrollWidth - innerWidth
		};
	});
	async function go(page, name) {
		const strip = page.locator('.project-tabs');
		for (let tries = 0; tries < 6; tries++) {
			const channels = page.locator('.mobile-bottom-nav').getByRole('button', { name: 'Channels', exact: true });
			if (await channels.isVisible()) await channels.click();
			await page.locator('.channel-sidebar-container').getByText(name, { exact: true }).filter({ visible: true }).first().click({ timeout: 4000 }).catch(() => {});
			if (await strip.waitFor({ timeout: 3000 }).then(() => true, () => false)) return;
		}
		assert.fail(`${name} does not open`);
	}
	for (const [width, height, panel] of [[1920, 1000, false], [1440, 900, false], [1440, 900, true], [1280, 800, true], [1100, 800, false], [1100, 800, true], [820, 900, false], [390, 844, false]]) {
		const phone = width < 600;
		const context = await app.device({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' });
		const page = await app.tab(context, mina);
		page.on('pageerror', (error) => errors.push(`${width}: ${error.message}`));
		for (const [short, name] of [['short', 'Market stall'], ['long', LONG], ['lore', 'Stall website']]) {
			await app.setLanguage(page, 'en');
			await go(page, name);
			const beside = page.locator('[data-panel-id][aria-pressed="true"]').first();
			if (!phone && !panel && await beside.isVisible()) await beside.click();
			if (!phone && panel && !(await beside.isVisible())) await page.locator('[data-panel-id]').first().click();
			for (const code of ['en', 'es', 'th']) {
				await app.setLanguage(page, code);
				await page.waitForTimeout(250);
				const at = `${width}${panel ? '-panel' : ''}-${short}-${code}`, seen = await look(page);
				if (process.env.WABI_HEADER_SIZES) console.log(at, JSON.stringify(seen));
				await app.picture(page, `header-${at}`);
				const bad = (what) => wrong.push(`${at}: ${what} ${JSON.stringify(seen)}`);
				if (seen.height > 57 || seen.tall.length) bad('more than one row');
				if (seen.outside.length || seen.page > 0) bad('something runs off the side');
				if (seen.last < -1) bad('the last menu is cut off');
				if (seen.menus.length !== (seen.folded ? 1 : 2)) bad('the menus are not there');
				if (phone) continue;
				if (seen.scrolls > 1 || seen.over.length) bad('a page is cut off');
				if (seen.name < Math.min(seen.whole, width < 1000 || seen.stage < 700 ? 100 : seen.folded ? 160 : 200) - 1) bad('the name is hard to read');
			}
		}
		if (width === 1280) {
			// Every page can be opened with a mouse, and Board stays in sight.
			await app.setLanguage(page, 'en');
			const strip = page.locator('.project-tabs');
			for (const name of ['Discussion', 'Files', 'Automations', 'Calendar', 'Catch up', 'Gallery', 'Board']) {
				await view(page, name);
				await strip.locator('[aria-current="page"]').filter({ hasText: name }).waitFor();
				await page.waitForTimeout(150);
				const seen = await look(page);
				if (seen.scrolls > 1 || seen.over.length || seen.last < -1 || !(await strip.getByRole('button', { name: 'Board', exact: true }).isVisible())) wrong.push(`1280-panel, ${name} open: ${JSON.stringify(seen)}`);
				if (name === 'Automations') await app.picture(page, 'header-1280-panel-automations');
			}
			// A reconnect brings new objects for the same project.
			const more = strip.getByRole('button', { name: 'More', exact: true });
			await more.click();
			const menu = page.getByRole('menuitemradio', { name: 'Reviews', exact: true });
			await menu.waitFor();
			await page.waitForTimeout(300);
			await app.picture(page, 'header-1280-panel-menu');
			const again = () => page.evaluate(async () => (await import('/src/lib/socket.ts')).channels.update((list) => list.map((channel) => ({ ...channel }))));
			await again();
			await page.waitForTimeout(400);
			assert(await menu.isVisible(), '"More" shuts when the list of channels comes again');
			await page.keyboard.press('Escape');
			await page.locator('.search-project').click();
			await page.getByRole('dialog').locator('input[type=search]').fill('paper bags');
			await again();
			await page.waitForTimeout(400);
			assert.equal(await page.getByRole('dialog').locator('input[type=search]').inputValue({ timeout: 2000 }), 'paper bags', 'the search shuts when the list of channels comes again');
			await page.keyboard.press('Escape');
			await page.getByRole('dialog').waitFor({ state: 'detached' });

			// With the room's own bar there is a switch in the row as soon as there is a second project: it needs its room.
			await page.locator('.project-bar-toggle').click();
			const others = await page.evaluate(async () => {
				const { channels } = await import('/src/lib/socket.ts');
				let all = [];
				channels.update((list) => { all = list; return list.filter((channel) => !['planning', 'lore'].includes(channel.type) || channel.name === 'Stall website'); });
				window.__all = all;
				return all.length;
			});
			assert(others > 2);
			await page.locator('.project-switch').waitFor({ state: 'detached' });
			await page.waitForTimeout(300);
			await page.evaluate(async () => (await import('/src/lib/socket.ts')).channels.set(window.__all));
			await page.locator('.project-switch').waitFor();
			await page.waitForTimeout(300);
			await app.picture(page, 'header-1280-panel-bar');
			const beside = await look(page);
			if (beside.scrolls > 1 || beside.over.length || beside.last < -1) wrong.push(`1280-panel, a second project appears: ${JSON.stringify(beside)}`);
			await page.locator('.project-bar-toggle').click();
		}
		if (width === 1440 && !panel) {
			// Larger text needs more room, and gives it back.
			await app.setLanguage(page, 'en');
			const strip = page.locator('.project-tabs'), size = (scale) => page.evaluate((scale) => document.documentElement.style.setProperty('--app-font-scale', scale), scale);
			await strip.getByRole('button', { name: 'Resources', exact: true }).waitFor();
			await size('1.6');
			await page.waitForTimeout(400);
			const seen = await look(page);
			await app.picture(page, 'header-1440-large-text');
			if (!seen.folded || seen.scrolls > 1 || seen.over.length || seen.outside.length) wrong.push(`1440 with large text: ${JSON.stringify(seen)}`);
			await size('1');
			await strip.getByRole('button', { name: 'Resources', exact: true }).waitFor();

			// The same while the name's own menu is open: that one stays, and the row is measured all the same.
			const nameMenu = page.locator('.project-name-row [aria-haspopup]');
			await nameMenu.click();
			await page.getByRole('menu').waitFor();
			await size('1.6');
			await strip.getByRole('button', { name: 'More', exact: true }).waitFor({ timeout: 3000 });
			assert(await page.getByRole('menu').isVisible(), 'the menu at the name shuts when the row is measured');
			await page.keyboard.press('Escape');
			await size('1');

			// A button that goes into "More" hands the keyboard on to it.
			await strip.getByRole('button', { name: 'Resources', exact: true }).focus();
			await size('1.6');
			await strip.getByRole('button', { name: 'More', exact: true }).waitFor();
			await page.waitForTimeout(300);
			assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'More', 'the keyboard loses its place when the row folds');
			await size('1');
			await strip.getByRole('button', { name: 'Resources', exact: true }).waitFor();
		}
		if (phone) {
			const strip = page.locator('.project-tabs');
			await app.setLanguage(page, 'en');
			await strip.getByRole('button', { name: 'Discussion', exact: true }).tap();
			await page.waitForTimeout(250);
			const [open, more] = await Promise.all(['Discussion', 'More'].map((name) => strip.getByRole('button', { name, exact: true }).boundingBox()));
			await app.picture(page, 'header-390-discussion');
			assert(open.x + open.width <= more.x + 1, 'the open page is under "More"');
			await page.setViewportSize({ width: 340, height });
			await page.waitForTimeout(400);
			const [left, right] = await Promise.all([strip.getByRole('button', { name: 'Discussion', exact: true }).boundingBox(), strip.getByRole('button', { name: 'More', exact: true }).boundingBox()]);
			assert(left.x >= 0 && left.x + left.width <= right.x + 1, `the open page is out of sight on a narrower phone: ${JSON.stringify([left, right])}`);
			await page.setViewportSize({ width, height });
			await page.getByText(READERS).waitFor();

			// From #general: the bar above does not name the project, so it does so itself, and another one is two taps away.
			await page.locator('.mobile-bottom-nav').getByRole('button', { name: 'Channels', exact: true }).tap();
			await page.locator('.channel-sidebar-container').getByText('general', { exact: true }).filter({ visible: true }).first().tap();
			await openWorkspace(page, WORKSPACES.project);
			const name = page.locator('.project-name__text'), board = page.locator('.project-content').getByText('Order paper bags', { exact: true });
			await name.waitFor();
			for (const [other, there] of [['Stall website', false], ['Market stall', true]]) {
				await name.tap();
				await page.waitForTimeout(250);
				await app.picture(page, `header-390-general-menu-${there ? 'back' : 'to'}`);
				await page.getByRole('menuitemradio', { name: other }).tap();
				await name.getByText(other, { exact: true }).waitFor();
				await (there ? board.first().waitFor() : board.first().waitFor({ state: 'detached' }));
			}
			await page.waitForTimeout(250);
			await app.picture(page, 'header-390-general');
			const seen = await look(page);
			assert(!seen.tall.length && !seen.outside.length && seen.page <= 0 && seen.name === seen.whole && seen.height <= 90, JSON.stringify(seen));
			await name.tap();
			await page.getByRole('menuitemradio', { name: 'Market stall' }).getByText(ABOUT).waitFor();
		}
		await context.close();
	}
	assert.deepEqual(wrong, []);

	// Both menus and the pages without room are in "More", it opens a page and wears its name, and a wider window gives all back.
	const context = await app.device({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
	const page = await app.tab(context, mina);
	await app.setLanguage(page, 'es');
	await go(page, 'Stall website');
	await app.setLanguage(page, 'en');
	await page.setViewportSize({ width: 1000, height: 800 });
	const strip = page.locator('.project-tabs');
	await strip.getByRole('button', { name: 'More', exact: true }).click();
	assert.deepEqual((await page.getByRole('menuitemradio').allTextContents()).map((name) => name.trim()), ['Calendar', 'Catch up', 'Decisions', 'Reviews', 'Workroom', 'Automations', 'Wiki', 'Forum', 'Gallery']);
	await app.picture(page, 'header-more');
	await page.getByRole('menuitemradio', { name: 'Decisions', exact: true }).click();
	await strip.getByRole('button', { name: 'More: Decisions', exact: true }).waitFor();
	assert.equal(await strip.locator('[aria-current="page"]').count(), 1);
	await page.setViewportSize({ width: 1920, height: 800 });
	for (const name of ['Calendar', 'Catch up', 'Project tools: Decisions', 'Resources']) await strip.getByRole('button', { name, exact: true }).waitFor();
	assert.match(await page.locator('.project-name').getAttribute('title'), /^Stall website/);
	await strip.getByRole('button', { name: 'Discussion', exact: true }).click();
	await page.getByText(READERS).waitFor();
	await go(page, 'Market stall');
	await page.locator('.project-name__text').click();
	await page.getByRole('menuitemradio', { name: 'Market stall' }).getByText(ABOUT).waitFor();
	await app.picture(page, 'header-name-menu');
	assert.deepEqual(errors, []);
	console.log('ok  one row at every width, in English, Spanish and Thai, with nothing cut off');
} catch (error) { await app.failed(); throw error; } finally { await app.stop(); }
