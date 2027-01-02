// Settings that change what they say, in the real app on an empty server of its own, with made-up people:
// the server rail on either side with everything that hangs on it, the send button, motion polish, status
// presets, the ringtone's numbers, the quote template, the picture behind the chat, a room's folder link and
// the search in every language. All of it is tried, then what failed is listed.
// Run from frontend, after a static build: node scripts/settings-do-browser-smoke.mjs
// WABI_SMOKE_SCREENSHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { pictureRooms } from './picture-rooms.mjs';
import { openSettings, resizeWindow, waitForAppShell } from './smoke-shell.mjs';

const app = await pictureRooms(chromium, 'settings');
const { origin, errors, call, register, room, device, open, openRoom, picture } = app;
const failed = [];
/** A check that fails is written down, and the others still run: `after` puts back what they start from. */
async function check(what, run, after) {
	try { await app.step(what, run); } catch (error) { failed.push(what); console.log(`FAIL  ${what}\n      ${String(error?.message ?? error).split('\n').slice(0, 6).join('\n      ')}`); }
	await after?.().catch((error) => console.log(`      and it did not go back: ${String(error?.message ?? error).split('\n')[0]}`));
}
const until = async (what, ask, within = 12_000) => { for (const end = Date.now() + within; !(await ask()); await new Promise((done) => setTimeout(done, 100))) assert.ok(Date.now() < end, what); };
const box = async (page, selector) => { const found = await page.locator(selector).first().boundingBox(); return found && { left: found.x, right: found.x + found.width, top: found.y, bottom: found.y + found.height, width: found.width }; };
const near = (a, b, by = 2) => Math.abs(a - b) <= by;
const SETTINGS = { name: /^(Settings|Ajustes|การตั้งค่า)$/ };
const dialog = (page) => page.getByRole('dialog', SETTINGS);
const closeSettings = async (page) => {
	for (let tries = 0; tries < 4 && await dialog(page).isVisible(); tries++) { await page.keyboard.press('Escape'); await page.waitForTimeout(250); }
	await dialog(page).waitFor({ state: 'hidden' });
};
const settingsPage = async (page, tab, part) => { await closeSettings(page); return openSettings(page, tab, part ? { part } : {}); };
const choose = async (page, group, option) => {
	const settings = await settingsPage(page, 'Layout & panels');
	await settings.getByRole('radiogroup', { name: group, exact: true }).getByRole('radio', { name: option, exact: true }).click();
	await page.waitForTimeout(900); // it is with the account after half a second
	await closeSettings(page);
};
const addon = async (page, search, options) => {
	const settings = await settingsPage(page, 'Add-ons');
	await settings.locator('.settings-content input[type="search"]').fill(search);
	await settings.getByRole('button', { name: new RegExp(`options for ${options}$`) }).click();
	return settings;
};
/** The server rail, the strip of stubs, the channel list and the page between them, from the left edge of the window. `edge` is where the strip begins, or the panel pinned beside it. */
const frame = async (page) => {
	const strip = await box(page, '.rail'), panel = await page.locator('.right-panel-zone.pinned').count() ? await box(page, '.right-panel-zone.pinned') : strip;
	const left = strip.left < page.viewportSize().width / 2;
	return { rail: await box(page, '.server-rail'), strip, list: await box(page, '.channel-sidebar-container'), page: await box(page, '.main-content'), edge: left ? Math.max(strip.right, panel.right) : Math.min(strip.left, panel.left) };
};
/** Everywhere the server rail was while `run` went on, picture by picture. */
const railDuring = async (page, run) => {
	await page.evaluate(() => {
		const seen = window.__rail = new Set();
		const look = () => { if (window.__rail !== seen) return; seen.add(Math.round(document.querySelector('.server-rail')?.getBoundingClientRect().left ?? -1)); requestAnimationFrame(look); };
		look();
	});
	await run();
	await page.waitForTimeout(600);
	return page.evaluate(() => { const seen = [...window.__rail]; window.__rail = null; return seen; });
};
const stubs = async (page, side) => {
	await page.getByRole('button', { name: 'Add panels' }).click();
	await page.getByRole('radiogroup', { name: 'Side', exact: true }).getByRole('radio', { name: side, exact: true }).click();
	await page.keyboard.press('Escape');
	await page.waitForTimeout(500);
	await page.keyboard.press('Escape'); // the tip of the button, which has the focus again
};
/** Nothing lies over the rail, and a press in the middle of it gets there. */
const free = (page) => page.evaluate(() => { const { left, width } = document.querySelector('.server-rail').getBoundingClientRect(); return Boolean(document.elementFromPoint(left + width / 2, innerHeight / 2)?.closest('.server-rail')); });

try {
	const mira = await register('mira');
	await room('harbour', 'text', mira);

	const WIDTH = 1440;
	const computer = await device(mira, { viewport: { width: WIDTH, height: 860 } });
	await computer.addInitScript((here) => {
		if (self.origin !== here || localStorage.getItem('wabi.savedServers.v1')) return;
		const server = (url, localAlias, order, folderId = null) => ({ url, localAlias, folderId, order, firstConnectedAt: 1, lastConnectedAt: 9 - order, lastUsername: null, lastDbUserId: null, hasRegisteredSession: false, hasGuestSession: false });
		localStorage.setItem('wabi.savedServers.v1', JSON.stringify({
			folders: [{ id: 'f1', name: 'Friends', order: 2, createdAt: 1, updatedAt: 1, collapsed: false }],
			entries: [server(here, 'Harbour', 0), server('https://two.example', 'Studio', 1), server('https://three.example', 'Garden', 2, 'f1'), server('https://four.example', 'Kitchen', 3, 'f1')]
		}));
	}, origin);
	const page = await open(computer);
	await openRoom(page, 'harbour');
	await page.locator('.server-rail').waitFor();

	await check('the server rail starts beside the channel list', async () => {
		const at = await frame(page);
		assert.ok(near(at.rail.left, 0) && near(at.list.left, at.rail.right) && near(at.page.left, at.list.right), JSON.stringify(at));
	});
	await check('with the navigation on the right it is there too, until somebody chooses a side for it', async () => {
		await choose(page, 'Navigation side', 'Right');
		const at = await frame(page);
		assert.ok(near(at.rail.right, WIDTH) && near(at.strip.right, at.rail.left) && near(at.list.right, at.edge) && near(at.page.right, at.list.left), JSON.stringify(at));
		await picture(page, 'both-right');
	}, () => choose(page, 'Navigation side', 'Left'));
	await check('"Server rail side: Right" puts the rail on the very edge of the window, outside the panel and its tabs', async () => {
		await choose(page, 'Server rail side', 'Right');
		const at = await frame(page);
		await picture(page, 'rail-right-people');
		assert.ok(near(at.rail.right, WIDTH) && near(at.strip.right, at.rail.left) && at.edge < at.strip.left - 200 && near(at.page.right, at.edge) && near(at.list.left, 0) && near(at.page.left, at.list.right), JSON.stringify(at));
	});
	await check('there it stays while a panel closes and opens', async () => {
		const people = page.locator('.stub[data-panel-id="users"]');
		assert.deepEqual(await railDuring(page, async () => { await people.click(); await page.locator('.right-panel-zone').waitFor({ state: 'detached' }); }), [WIDTH - 84]);
		await page.mouse.move(600, 400);
		await page.waitForTimeout(300);
		await picture(page, 'rail-right');
		const alone = await frame(page);
		assert.ok(near(alone.page.right, alone.strip.left) && near(alone.strip.right, alone.rail.left), JSON.stringify(alone));
		assert.deepEqual(await railDuring(page, () => people.click()), [WIDTH - 84]);
		await people.click();
		await page.mouse.move(600, 400);
		await page.waitForTimeout(400);
	});
	await check('it is still there after a reload, and nothing covers it', async () => {
		await page.reload();
		await page.evaluate(() => {
			window.__under = 0;
			const look = () => { const [strip, middle] = ['.rail', '.main-content'].map((one) => document.querySelector(one)?.getBoundingClientRect()); if (strip && middle) window.__under = Math.max(window.__under, middle.right - strip.left); requestAnimationFrame(look); };
			look();
		});
		const seen = await railDuring(page, async () => { await waitForAppShell(page); await page.locator('.server-rail').waitFor(); });
		assert.deepEqual(seen.filter((left) => left !== -1), [WIDTH - 84], 'it starts on its side');
		const under = await page.evaluate(() => window.__under);
		assert.ok(under <= 1, `the page never lies under the strip while it starts: ${under}`);
		const at = await frame(page);
		assert.ok(near(at.rail.right, WIDTH) && near(at.strip.right, at.rail.left) && near(at.page.right, at.edge), JSON.stringify(at));
		assert.ok(await free(page), 'nothing covers it');
	});
	await check('the menu of a folder opens into the window, beside the rail', async () => {
		const rail = await box(page, '.server-rail');
		await page.locator('.server-rail .folder-pill').click();
		const menu = page.getByRole('menu').filter({ hasText: 'Kitchen' });
		await menu.waitFor();
		const at = await menu.boundingBox();
		await picture(page, 'folder-menu');
		const onTop = await page.evaluate(({ x, y, width, height }) => [0.1, 0.5, 0.95].every((share) => document.elementFromPoint(x + width * share, y + height / 2)?.closest('[role="menu"]')), at);
		await page.keyboard.press('Escape');
		assert.ok(onTop, 'the strip of stubs does not cover the menu');
		assert.ok(at.x >= 0 && at.x + at.width <= rail.left + 1, JSON.stringify({ at, rail }));
	});
	await check('the list of servers opens beside the rail, on its side', async () => {
		const rail = await box(page, '.server-rail');
		await page.locator('.server-rail').getByRole('button', { name: 'Add or switch servers' }).click();
		await page.locator('.server-switcher').waitFor();
		await page.waitForTimeout(400);
		const at = await box(page, '.server-switcher');
		await picture(page, 'server-list');
		assert.ok(await page.evaluate((x) => document.elementFromPoint(x, innerHeight / 2)?.closest('.server-switcher') !== null, rail.left - 20), 'the strip of stubs does not cover it');
		await page.keyboard.press('Escape');
		await page.locator('.server-switcher').waitFor({ state: 'hidden' });
		assert.ok(near(at.right, rail.left) && at.left > WIDTH / 2, JSON.stringify({ at, rail }));
	});
	await check('the channel list follows the hand that pulls its edge', async () => {
		for (const [side, way] of [['Left', 1], ['Right', -1]]) {
			await choose(page, 'Navigation side', side);
			for (const rail of ['Right', 'Left']) {
				await choose(page, 'Server rail side', rail);
				const before = await box(page, '.channel-sidebar-container'), grip = await page.locator('.resize-handle-channel').boundingBox();
				const from = { x: grip.x + grip.width / 2, y: grip.y + 300 };
				await page.mouse.move(from.x, from.y);
				await page.mouse.down();
				await page.mouse.move(from.x + way * 15, from.y, { steps: 3 });
				await page.mouse.move(from.x + way * 30, from.y, { steps: 3 });
				await page.mouse.up();
				const after = await box(page, '.channel-sidebar-container');
				assert.ok(near(after.width - before.width, 30, 6), `channels ${side}, rail ${rail}: ${before.width} became ${after.width}`);
				await page.mouse.move(from.x + way * 30, from.y);
				await page.mouse.down();
				await page.mouse.move(from.x + way * 15, from.y, { steps: 3 });
				await page.mouse.move(from.x, from.y, { steps: 3 });
				await page.mouse.up();
			}
		}
	}, () => choose(page, 'Navigation side', 'Left'));
	await check('the rail on the left, the channels on the right: each on its own side', async () => {
		await choose(page, 'Navigation side', 'Right');
		await choose(page, 'Server rail side', 'Left');
		const at = await frame(page);
		assert.ok(near(at.rail.left, 0) && near(at.page.left, at.rail.right) && near(at.list.right, at.edge) && near(at.page.right, at.list.left), JSON.stringify(at));
		await picture(page, 'rail-left-channels-right');
	}, async () => { await choose(page, 'Navigation side', 'Left'); await choose(page, 'Server rail side', 'Right'); });
	await check('a side panel leaves the rail free', async () => {
		await page.getByRole('button', { name: 'Add panels' }).click();
		await page.getByRole('button', { name: 'Add Media to the rail' }).click();
		await page.locator('.stub[data-panel-id="media"]').click();
		await page.locator('.right-panel').waitFor();
		await page.waitForTimeout(500);
		const at = await frame(page), panel = await box(page, '.right-panel');
		await picture(page, 'panel-and-rail');
		assert.ok(panel.width > 200 && near(at.rail.right, WIDTH) && near(panel.right, at.strip.left) && near(at.page.right, panel.left), JSON.stringify({ ...at, panel }));
		assert.ok(await free(page), 'nothing covers it');
		await settingsPage(page, 'Layout & panels');
		await picture(page, 'settings-layout');
		await closeSettings(page);
	});
	/** Pulls the edge of the panel toward the page by 60 and back again, and says what its width did. The hand takes the middle of the grip, four beside the edge. */
	const pullPanel = async (toPage) => {
		const width = async () => (await box(page, '.right-panel-zone')).width, grip = await page.locator('.resize-handle-right').boundingBox();
		const from = { x: grip.x + grip.width / 2, y: grip.y + 400 }, widths = [await width()];
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		for (const way of [30, 60, 0]) { await page.mouse.move(from.x + toPage * way, from.y, { steps: 3 }); await page.waitForTimeout(80); widths.push(await width()); }
		await page.mouse.up();
		return widths.map((one) => Math.round(one - widths[0]));
	};
	await check('the edge of a panel follows the hand that pulls it, and the rail stays', async () => {
		let moved;
		assert.deepEqual(await railDuring(page, async () => { moved = await pullPanel(-1); }), [WIDTH - 84]);
		assert.ok([0, 30, 60, 0].every((want, at) => near(moved[at], want, 5)), JSON.stringify(moved));
	}, () => page.locator('.stub[data-panel-id="media"]').click());
	await check('a tab can be peeked at, and the peek goes when the pointer does', async () => {
		await page.mouse.move(600, 400);
		await page.waitForTimeout(400);
		await page.keyboard.down('Shift');
		const stub = await page.locator('.stub[data-panel-id="media"]').boundingBox();
		const seen = await railDuring(page, async () => {
			await page.mouse.move(stub.x + stub.width / 2, stub.y + 20, { steps: 4 });
			await page.locator('.right-panel-zone.peek').waitFor();
			await page.waitForTimeout(500);
		});
		const peek = await box(page, '.right-panel-zone.peek'), at = await frame(page);
		await picture(page, 'peek');
		assert.deepEqual(seen, [WIDTH - 84]);
		assert.ok(near(peek.right, at.strip.left) && near(at.page.right, at.strip.left), JSON.stringify({ ...at, peek }));
		// Into the panel it stays, out over the rail it goes.
		await page.mouse.move(peek.left + 60, 400, { steps: 6 });
		await page.waitForTimeout(700);
		assert.ok(await page.locator('.right-panel-zone.peek:not(.closing)').isVisible(), 'the pointer is in it');
		await page.keyboard.up('Shift');
		await page.mouse.move(at.rail.left + 40, 600, { steps: 12 });
		await page.locator('.right-panel-zone').waitFor({ state: 'detached' });
	}, async () => { await page.keyboard.up('Shift'); await page.mouse.move(600, 400); });
	await check('a panel taken out of the strip goes back onto it', async () => {
		await page.locator('.stub[data-panel-id="media"]').click();
		await page.waitForTimeout(500);
		const head = await box(page, '.right-panel .w-panel__a');
		const grab = { x: head.left + 60, y: head.top + 20 };
		await page.mouse.move(grab.x, grab.y);
		await page.mouse.down();
		await page.mouse.move(grab.x - 250, grab.y + 120, { steps: 8 });
		await page.mouse.up();
		const float = page.locator('.float');
		await float.waitFor();
		const out = await box(page, '.float'), strip = await box(page, '.rail');
		await page.mouse.move(out.left + 60, out.top + 18);
		await page.mouse.down();
		await page.mouse.move(strip.left + 10, 300, { steps: 10 });
		await page.waitForTimeout(150);
		await page.mouse.up();
		await float.waitFor({ state: 'detached' });
		await page.waitForTimeout(400);
		const at = await frame(page), panel = await box(page, '.right-panel-zone.pinned');
		assert.ok(near(panel.right, at.strip.left) && near(at.rail.right, WIDTH), JSON.stringify({ ...at, panel }));
	}, async () => { if (await page.locator('.right-panel-zone.pinned').count()) await page.locator('.stub[data-panel-id="media"]').click(); });
	await check('a panel sent to the side leaves the servers free, and a hand may still pull it over them', async () => {
		await choose(page, 'Server rail side', 'Left');
		await page.locator('.stub[data-panel-id="media"]').click();
		await page.waitForTimeout(500);
		const pull = async (head, ...way) => {
			const from = await box(page, head);
			await page.mouse.move(from.left + 60, from.top + 18);
			await page.mouse.down();
			for (const [x, y] of way) await page.mouse.move(x, y, { steps: 8 });
			await page.waitForTimeout(150);
			await page.mouse.up();
			await page.waitForTimeout(400);
			return box(page, '.float');
		};
		const rail = await box(page, '.server-rail');
		const side = await pull('.right-panel .w-panel__a', [700, 300], [4, 430]);
		await picture(page, 'panel-at-the-side');
		assert.ok(near(side.left, rail.right) && side.width > 500, JSON.stringify({ side, rail }));
		assert.ok(await free(page), 'every server can be clicked');
		await page.locator('.float__head').dblclick({ position: { x: 200, y: 8 } });
		await page.waitForTimeout(400);
		const back = await box(page, '.float');
		assert.ok(back.left >= rail.right - 1 && back.width < side.width, JSON.stringify({ back, rail }));
		const over = await pull('.float__head', [400, 400], [60, 430]);
		assert.ok(over.left < rail.right - 20, JSON.stringify({ over, rail }));
	}, async () => { await page.locator('.float').getByRole('button', { name: 'Close Media' }).click(); await choose(page, 'Server rail side', 'Right'); });
	await check('on the left it is the same: rail, tabs, panel, page', async () => {
		await choose(page, 'Server rail side', 'Left');
		await choose(page, 'Navigation side', 'Right');
		await stubs(page, 'Left');
		const media = page.locator('.stub[data-panel-id="media"]');
		assert.deepEqual(await railDuring(page, () => media.click()), [0]);
		const at = await frame(page), moved = await pullPanel(1);
		await picture(page, 'all-left');
		assert.ok(near(at.rail.left, 0) && near(at.strip.left, at.rail.right) && at.edge > at.strip.right + 200 && near(at.page.left, at.edge) && near(at.list.right, WIDTH) && near(at.page.right, at.list.left), JSON.stringify(at));
		assert.ok([0, 30, 60, 0].every((want, step) => near(moved[step], want, 5)), JSON.stringify(moved));
		await media.click();
	}, async () => { await stubs(page, 'Right'); await choose(page, 'Navigation side', 'Left'); await choose(page, 'Server rail side', 'Right'); });
	await check('a narrow window keeps the rail on its side, and the channels open over the page', async () => {
		await resizeWindow(page, { width: 900, height: 760 });
		await page.waitForTimeout(500);
		const at = await frame(page);
		await picture(page, 'narrow-window');
		assert.ok(near(at.rail.right, 900) && near(at.strip.right, at.rail.left) && near(at.list.left, 0), JSON.stringify(at));
		// No room beside the page: the panel lies over it, up to the strip.
		const media = page.locator('.stub[data-panel-id="media"]');
		await media.click();
		await page.locator('.right-panel-zone.peek').waitFor();
		await page.waitForTimeout(400);
		const over = await box(page, '.right-panel-zone.peek'), shade = await box(page, '.stage-scrim');
		await picture(page, 'narrow-window-panel');
		await page.keyboard.press('Escape');
		await page.locator('.right-panel-zone').waitFor({ state: 'detached' });
		assert.ok(near(over.right, at.strip.left) && near(shade.right, at.strip.left) && near(shade.left, at.list.right), JSON.stringify({ over, shade, at }));
		await page.locator('.compact-sidebar-toggle').click();
		await page.waitForTimeout(500);
		const wide = await box(page, '.channel-sidebar-container > .channel-sidebar');
		await picture(page, 'narrow-window-channels');
		assert.ok(wide.width > 150 && near(wide.left, 0), JSON.stringify(wide));
	}, async () => { await page.keyboard.press('Escape'); await resizeWindow(page, { width: WIDTH, height: 860 }); });

	const sendKey = page.locator('.composer .composer__send'), field = page.locator('.composer .composer__input');
	await check('the send button goes when it is switched off, and Enter still sends', async () => {
		await openRoom(page, 'harbour');
		await sendKey.waitFor();
		const settings = await settingsPage(page, 'Chat & uploads');
		await settings.getByRole('switch', { name: 'Send button' }).click();
		await closeSettings(page);
		await picture(page, 'no-send-button');
		assert.equal(await sendKey.isVisible(), false);
		await field.fill('Sent with Enter');
		await field.press('Enter');
		await page.locator('.message', { hasText: 'Sent with Enter' }).waitFor();
		await (await settingsPage(page, 'Chat & uploads')).getByRole('switch', { name: 'Send button' }).click();
		await closeSettings(page);
		assert.ok(await sendKey.isVisible());
	});

	/** How the menu of a room comes in: where it starts and how long it takes. */
	const comesIn = async () => {
		await page.evaluate(() => {
			window.__cameIn = null;
			addEventListener('animationstart', function once(event) {
				if (!event.animationName.startsWith('w-enter')) return;
				removeEventListener('animationstart', once);
				const [run] = event.target.getAnimations().filter((one) => one.animationName === event.animationName);
				const [{ translate, scale }] = run.effect.getKeyframes();
				window.__cameIn = { translate, scale, time: Math.round(run.effect.getTiming().duration) };
			});
		});
		await page.locator('.channel-sidebar-container').getByRole('button', { name: /\bharbour\b/ }).first().click({ button: 'right' });
		await page.getByRole('menu').first().waitFor();
		await until('the menu came in', () => page.evaluate(() => Boolean(window.__cameIn)));
		await page.keyboard.press('Escape');
		return page.evaluate(() => window.__cameIn);
	};
	const polish = async (run) => { const settings = await settingsPage(page, 'Accessibility'); await run(settings); await closeSettings(page); };
	const style = (name) => polish(async (settings) => { await settings.getByRole('combobox', { name: 'Motion style' }).or(settings.getByRole('button', { name: /^Motion style/ })).first().click(); await page.getByRole('menuitemradio', { name, exact: true }).click(); });
	await check('menus come in as they always did until motion polish is changed', async () => {
		const first = await comesIn();
		assert.match(first.translate, /^0(px)? 4px$/);
		assert.equal(first.time, 180);
	});
	await check('motion polish counts for menus: its detail, its style, its time and off', async () => {
		await polish((settings) => settings.getByRole('radiogroup', { name: 'Detail' }).getByRole('radio', { name: 'Full', exact: true }).click());
		assert.match((await comesIn()).translate, /^0(px)? 10px$/);
		await style('Scale');
		const scaled = await comesIn();
		assert.deepEqual([scaled.translate, scaled.scale], ['0px', '0.96']);
		await polish((settings) => settings.getByRole('slider', { name: 'Duration' }).fill('1.6'));
		assert.equal((await comesIn()).time, 288);
		await polish((settings) => settings.getByRole('switch', { name: 'Motion polish' }).click());
		const off = await comesIn();
		assert.deepEqual([off.translate, off.scale], ['0px', '1']);
	});

	await check('name colors: on the name, as a dot beside it, or not at all, in the messages that are there already', async () => {
		const name = page.locator('.message-header .profile-nameplate').first();
		const looks = () => name.evaluate((node) => { const text = getComputedStyle(node.querySelector('.profile-name-text')), dot = getComputedStyle(node, '::before'); return { plain: text.color === getComputedStyle(node).color, dot: dot.content === 'none' ? null : dot.width }; });
		const pick = (choice) => polish((settings) => settings.getByRole('radiogroup', { name: 'Name colors' }).getByRole('radio', { name: choice, exact: true }).click());
		assert.deepEqual(await looks(), { plain: false, dot: null });
		await pick('Dot only');
		assert.deepEqual(await looks(), { plain: true, dot: '6px' });
		await picture(page, 'name-dot');
		await pick('Off');
		assert.deepEqual(await looks(), { plain: true, dot: null });
		await pick('Colored name');
		assert.deepEqual(await looks(), { plain: false, dot: null });
	});

	await check('Color assist and Old monitor count together', async () => {
		const filter = () => page.evaluate(() => getComputedStyle(document.body).filter);
		await polish((settings) => settings.getByRole('switch', { name: 'Color assist' }).click());
		const alone = await filter();
		assert.match(alone, /^saturate\([\d.]+\) contrast\([\d.]+\)$/);
		await settingsPage(page, 'Appearance', 'Effects');
		await page.locator('#crt-distortion').fill('0.4');
		// Without a graphics card the glass is soon too slow and lets go of its filter: the first look counts.
		let both = '';
		await until('the old monitor is on', async () => (both = await filter()).includes('url('));
		assert.ok(both.endsWith(alone), `${both} should end with ${alone}`);
		await page.locator('#crt-distortion').fill('0');
		await until('it is off again', async () => (await filter()) === alone);
		await closeSettings(page);
		await polish((settings) => settings.getByRole('switch', { name: 'Color assist' }).click());
		assert.equal(await filter(), 'none');
	});

	const me = page.locator('.profile-card .sb-foot-avatar');
	await check('your status is the same everywhere, wherever it was changed', async () => {
		const settings = await settingsPage(page, 'Profile', 'About you');
		await settings.getByRole('radiogroup', { name: 'Show me as' }).getByRole('radio', { name: 'Do not disturb', exact: true }).click();
		const words = await settings.locator('#profile-presence-label').boundingBox();
		await settings.locator('#profile-presence-label').scrollIntoViewIfNeeded();
		await picture(page, 'status');
		assert.ok(words.width >= 200, `the words beside the choices have room: ${words.width}`);
		await closeSettings(page);
		await until('the foot says so', async () => /Do not disturb/.test(await me.getAttribute('aria-label')), 3000);
	});
	await check('a status preset brings its status, and its words go with the add-on', async () => {
		const settings = await addon(page, 'status', 'Status presets');
		await settings.getByPlaceholder('Preset label').fill('At the docks');
		await settings.getByRole('button', { name: 'Add preset' }).click();
		const made = settings.locator('.addon-item', { hasText: 'At the docks' });
		await made.getByRole('button', { name: 'Apply' }).click();
		await closeSettings(page);
		await until('the foot has the words', async () => /At the docks/.test(await page.locator('.profile-card').innerText()), 4000);
		assert.match(await me.getAttribute('aria-label'), /Online/);
		const again = await settingsPage(page, 'Add-ons');
		await again.locator('.settings-content input[type="search"]').fill('status');
		await again.getByRole('switch', { name: 'Status presets' }).click();
		await closeSettings(page);
		await until('the words are gone', async () => !/At the docks/.test(await page.locator('.profile-card').innerText()), 4000);
	});

	await check('a number for the ringtone can be typed', async () => {
		await page.evaluate(() => localStorage.setItem('callRingtoneMode', 'custom-synth'));
		const settings = await settingsPage(page, 'Notifications');
		await settings.locator('[aria-controls="notif-synth-editor"]').click();
		const tone = settings.locator('#notif-synth-primaryToneHz');
		await tone.click();
		await page.keyboard.press('ControlOrMeta+a');
		await page.keyboard.press('Backspace');
		await page.keyboard.type('440');
		assert.equal(await tone.inputValue(), '440');
		await page.keyboard.press('Tab');
		assert.equal(await tone.inputValue(), '440');
		await tone.fill('');
		await page.keyboard.press('Tab');
		assert.equal(await tone.inputValue(), '440', 'an emptied field keeps what it had');
		await tone.scrollIntoViewIfNeeded();
		await picture(page, 'ringtone');
	});
	await check('your own quote template is there when Settings opens again', async () => {
		const template = '{user} said: {text}';
		let settings = await addon(page, 'quote', 'Custom quotes');
		await settings.locator('textarea.addon-template').fill(template);
		await settings.getByRole('button', { name: 'Save template' }).click();
		await page.reload();
		await waitForAppShell(page);
		settings = await addon(page, 'quote', 'Custom quotes');
		assert.equal(await settings.locator('textarea.addon-template').inputValue(), template);
	});
	await check('when the server does not answer, the connection details say so', async () => {
		await page.route('**/api/media/runtime', (route) => route.abort());
		const settings = await settingsPage(page, 'Audio & video');
		await settings.locator('[aria-controls="audio-troubleshooting"]').click();
		await settings.getByText("The server didn't answer.").waitFor({ timeout: 8000 });
		await page.unroute('**/api/media/runtime');
	});
	await check('what does nothing is no longer offered', async () => {
		const settings = await settingsPage(page, 'Accessibility');
		assert.equal(await settings.getByText('Simple animations').count(), 0);
		await settings.getByRole('tab', { name: 'Add-ons', exact: true }).click();
		for (const [search, name] of [['channel', 'Server channel count'], ['last', 'Last message date']]) {
			await settings.locator('.settings-content input[type="search"]').fill(search);
			await page.waitForTimeout(200);
			assert.equal(await settings.getByText(name, { exact: true }).count(), 0, name);
		}
	});

	await check('a picture kept inside an older theme can be taken away for good', async () => {
		const theme = await call('/user/theme', 'GET', undefined, mira);
		const colors = { bgSecondary: '#101417', bgTertiary: '#1a2024', bgPrimary: '#0b0e10', textPrimary: '#eceff1', textSecondary: '#b6bfc4', accentHex: '#6fa8b8', accent: '#6fa8b8' };
		await call('/user/theme', 'POST', { ...theme, theme_id: 'custom', custom_theme: { colors, backgroundImage: { url: '/favicon.png', opacity: 0.4 } } }, mira);
		const older = await device(mira, { viewport: { width: WIDTH, height: 860 } }), there = await open(older);
		let settings = await openSettings(there, 'Appearance', { part: 'Chat & profiles' });
		const remove = settings.locator('.backdrop-settings').getByRole('button', { name: 'Remove', exact: true });
		await remove.click();
		await remove.waitFor({ state: 'hidden' });
		await there.waitForTimeout(800);
		const kept = await call('/user/theme', 'GET', undefined, mira);
		assert.equal(kept.theme_id, 'custom');
		assert.ok(!kept.custom_theme?.backgroundImage, JSON.stringify(kept.custom_theme));
		assert.equal(kept.custom_theme.colors.bgSecondary, '#101417');
		await older.close();
	});

	await check('the folder link of a room is filled in when its settings open', async () => {
		const project = await room('blueprints', 'lore', mira);
		await page.route('**/api/addons', async (route) => {
			const answer = await route.fetch(), body = await answer.json();
			const lore = { id: 'lore', name: 'Lore', enabled: true, available: true, compiled: true };
			await new Promise((done) => setTimeout(done, 600));
			await route.fulfill({ response: answer, json: { ...body, addons: [...(body.addons ?? []).filter((one) => one.id !== 'lore'), { ...(body.addons ?? []).find((one) => one.id === 'lore'), ...lore }] } });
		});
		await page.route('**/api/addons/lore/binding/*', (route) => route.fulfill({ json: { binding: { channel_id: 1, repo_channel_id: Number.parseInt(String(project).replace(/^ch_/, ''), 16), path: '/plans/boat', branch: 'main', mode: 'direct', allowed_types: [] } } }));
		await page.reload();
		await waitForAppShell(page);
		await page.locator('.channel-sidebar-container').getByRole('button', { name: /\bharbour\b/ }).first().click({ button: 'right' });
		await page.getByRole('menuitem', { name: /settings/i }).first().click();
		await until('the folder is there', () => page.evaluate(() => [...document.querySelectorAll('input')].some((input) => input.value === '/plans/boat')), 8000);
		await page.unroute('**/api/addons');
		await page.unroute('**/api/addons/lore/binding/*');
	});

	await check('the search of the settings goes to the row in every language', async () => {
		for (const language of ['es', 'th']) {
			const words = JSON.parse(await readFile(new URL(`../src/lib/i18n/locales/${language}.json`, import.meta.url), 'utf8'));
			const there = await device(mira, { viewport: { width: 1280, height: 800 } });
			await there.addInitScript((code) => { if (self.origin !== 'null') localStorage.setItem('wabi_locale', code); }, language);
			const other = await open(there);
			await other.keyboard.press('ControlOrMeta+,').catch(() => {});
			if (!(await dialog(other).isVisible())) await other.getByRole('button', SETTINGS).first().click();
			await dialog(other).waitFor();
			for (const row of [words.a11y.color_assist, words.appset.avatars]) {
				await other.getByRole('combobox', { name: words.settings.search }).fill(row);
				await picture(other, `search-${language}`);
				await other.getByRole('option', { name: new RegExp(row.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click({ timeout: 4000 });
				const found = other.locator('.settings-found');
				await found.waitFor({ state: 'attached', timeout: 4000 });
				assert.ok((await found.innerText()).includes(row));
			}
			// The add-ons have a search of their own, and it knows the names of the rows as well.
			await dialog(other).getByRole('tab', { name: words.settings.tabs.addons, exact: true }).click();
			await dialog(other).locator('.settings-content input[type="search"]').fill(words.addon_navigation.muted_label);
			await dialog(other).getByRole('button', { name: words.addon.show_options.replace('{name}', words.addon_navigation.muted_label) }).click();
			await dialog(other).getByText(words.addon_navigation.muted_none).waitFor();
			await picture(other, `addons-${language}`);
			await there.close();
		}
	});

	const hand = await app.phone(mira, 'en'), small = await open(hand);
	await check('a phone offers only the layout rows that do something there, and keeps its send button', async () => {
		await small.evaluate(() => {
			localStorage.setItem('accessibilitySettings', JSON.stringify({ ...JSON.parse(localStorage.getItem('accessibilitySettings') ?? '{}'), clickableSendEnabled: false }));
		});
		await small.reload();
		await waitForAppShell(small);
		assert.equal(await small.locator('.server-rail').count(), 0);
		await openRoom(small, 'harbour');
		await small.locator('.composer .composer__send').waitFor();
		await picture(small, 'phone-send');
		await small.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'layout' } })));
		await small.getByText('Open to', { exact: true }).waitFor();
		await picture(small, 'phone-layout');
		for (const row of ['Server rail side', 'Server rail', 'Navigation side', 'Visible navigation', 'Peek a side panel', 'Keep panels inline']) assert.equal(await small.getByText(row, { exact: true }).count(), 0, row);
	});

	assert.deepEqual(errors, [], 'the page threw nothing');
	assert.deepEqual(failed, [], `${failed.length} did not do what they say`);
	console.log('PASS: the settings do what they say');
} finally { await app.stop(); }
