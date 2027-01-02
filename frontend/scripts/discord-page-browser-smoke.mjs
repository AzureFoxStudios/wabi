// The page's half of Discord in the desktop app, in a browser against a server of its own: the tile, where the surface
// stands, what Wabi leaves out of it (a menu, the settings, the dock), the way back to where one was, closing it, and a
// browser that has no tile at all. The app's half is pretended here (`surface` keeps what it was told); what the real
// one does with it is in scripts/desktop-discord-native-smoke.mjs.
// Run from frontend: node scripts/discord-page-browser-smoke.mjs        WABI_SMOKE_SCREENSHOTS=<folder> keeps pictures.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const server = await emptyServer();
const { origin } = server;
async function call(path, body, person) {
	const response = await fetch(`${origin}/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(person ? { Authorization: `Bearer ${person.accessToken}` } : {}) }, body: JSON.stringify(body) });
	return response.json().catch(() => null);
}
const owner = await call('/auth/register', { username: 'mira', password: 'Disposable-Discord-2027!' });
await call('/server-center/owner-setup/done', {}, owner);
const boats = (await call('/channels', { name: 'boats', channel_type: 'text' }, owner)).id;
for (let line = 1; line <= 60; line++) await call('/messages', { channel_id: boats, content: `Line ${line} about the raft` }, owner);

function theApp(engine) {
	const surface = (window.surface = { told: [], shown: false, running: false, ready: false });
	const heard = new Map();
	const calls = new Map();
	let id = 0;
	const news = () => ({ running: surface.running, ready: surface.ready, unread: 0, dot: false, fetching: surface.fetching ?? null, allowed: surface.allowed ?? false, asks: surface.asks?.[0] ?? null, trouble: null });
	surface.say = (event, payload) => { for (const handler of heard.get(event) ?? []) calls.get(handler)?.({ event, id: 0, payload }); };
	surface.up = () => { surface.ready = true; surface.say('discord-news', news()); };
	const commands = {
		discord_there: () => true,
		discord_engine: () => engine,
		host_status: () => ({ running: engine === 'chromium-after-restart' }),
		discord_was_waited_for: () => localStorage.getItem('check-waited') === '1',
		discord_start_again: ({ throughX11 }) => { surface.again = throughX11; throw new Error('this check can’t start again'); },
		discord_news: news,
		discord_open: ({ place }) => { Object.assign(surface, { shown: true, running: true, place }); surface.told.push(place); return news(); },
		discord_place: ({ place }) => { surface.place = place; surface.told.push(place); },
		discord_hide: () => { surface.shown = false; },
		discord_close: () => { Object.assign(surface, { shown: false, running: false, ready: false }); },
		discord_take_back: () => { surface.allowed = false; surface.say('discord-news', news()); },
		discord_answer: ({ device, allow }) => { surface.answers = [...(surface.answers ?? []), `${device} ${allow}`]; surface.asks = surface.asks.filter((one) => one !== device); surface.say('discord-news', news()); },
		'plugin:event|emit': () => null,
		'plugin:event|unlisten': () => null,
		'plugin:event|listen': ({ event, handler }) => { heard.set(event, [...(heard.get(event) ?? []), handler]); return ++id; }
	};
	window.__TAURI_INTERNALS__ = {
		metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
		transformCallback: (run) => { calls.set(++id, run); return id; },
		unregisterCallback() {},
		convertFileSrc: (path) => path,
		async invoke(command, args) {
			if (command in commands) return commands[command](args);
			throw new Error(`not in this check: ${command}`);
		}
	};
	window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
}

const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
const errors = [];
async function signedIn(app, engine = 'chromium') {
	const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'en-US' })).newPage();
	page.setDefaultTimeout(20_000);
	page.on('pageerror', (error) => errors.push(error.message));
	if (app) await page.addInitScript(theApp, engine);
	await page.addInitScript(({ origin, person }) => {
		if (location.origin !== origin || sessionStorage.getItem('fixture-seeded')) return;
		sessionStorage.setItem('fixture-seeded', '1');
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, person.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, person.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.user.id));
		sessionStorage.setItem('wabi.serverUrlOfTab', origin);
		localStorage.setItem('notificationsEnabled', 'false');
		// A picture behind the chat that moves.
		localStorage.setItem('wabi.chatBackdrop', JSON.stringify({ scene: 'koi', motion: 0.65, dim: 0.16, frost: 0.32, version: 2 }));
	}, { origin, person: owner });
	await page.goto(origin);
	await waitForAppShell(page, { timeout: 90_000 });
	return page;
}
let shots = 0, failures = 0, page;
const picture = async (name) => { if (pictures) await page.screenshot({ path: join(pictures, `discord-page-${String(++shots).padStart(2, '0')}-${name}.png`) }); };
const step = async (name, run) => {
	try { await run(); console.log(`ok    ${name}`); }
	catch (error) {
		failures++;
		console.log(`FAIL  ${name}\n      ${String(error.stack ?? error).split('\n').slice(0, 12).join('\n      ')}`);
		await picture('failed').catch(() => {});
	}
};
const tile = () => page.locator('.rail-apart .server-pill');
const surface = () => page.evaluate(() => { const { told, shown, running, place } = window.surface; return { times: told.length, shown, running, place }; });
const box = (selector) => page.locator(selector).first().evaluate((part) => { const at = part.getBoundingClientRect(); return [at.left, at.top, at.width, at.height]; });
/** What was told last, once it has stopped changing. */
async function settled() {
	for (let before = -1; ;) {
		const now = await surface();
		if (now.times === before) return now.place;
		before = now.times;
		await page.waitForTimeout(700);
	}
}
/** Whether the surface lets the whole of this part be seen. */
function leavesOut(place, [left, top, width, height], name) {
	const [l, t, r, b] = [Math.max(left, place.left), Math.max(top, place.top), Math.min(left + width, place.left + place.width), Math.min(top + height, place.top + place.height)];
	assert.ok(r - l > 4 && b - t > 4, `${name} stands over Discord at all`);
	for (const [x, y] of [[l + 2, t + 2], [r - 2, t + 2], [l + 2, b - 2], [r - 2, b - 2], [(l + r) / 2, (t + b) / 2]]) {
		assert.ok(place.cuts.some(([cl, ct, cw, ch]) => x >= cl && y >= ct && x <= cl + cw && y <= ct + ch), `${name} would be hidden at ${Math.round(x)},${Math.round(y)}: ${JSON.stringify(place)}`);
	}
}

try {
	await step('a browser has no tile', async () => {
		page = await signedIn(false);
		await page.waitForTimeout(500);
		assert.equal(await tile().count(), 0);
		await page.context().close();
	});

	await step('the tile lays Discord from the rail to the dock, and Wabi’s page is as it was afterwards', async () => {
		page = await signedIn(true);
		await page.getByRole('button', { name: /\bboats\b/ }).first().click();
		await page.locator('.chat-container .message').last().waitFor();
		const list = await page.evaluateHandle(() => {
			let part = document.querySelector('.chat-container .message');
			while (part && !(part.scrollHeight > part.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(part).overflowY))) part = part.parentElement;
			return part;
		});
		await list.evaluate((part) => { part.scrollTop = Math.round(part.scrollHeight / 3); });
		await page.waitForTimeout(400);
		const before = await list.evaluate((part) => part.scrollTop);
		const frames = await page.evaluate(async () => {
			const frame = window.requestAnimationFrame;
			let count = 0;
			window.requestAnimationFrame = (run) => (count++, frame.call(window, run));
			await new Promise((done) => setTimeout(done, 1000));
			window.requestAnimationFrame = frame;
			return count;
		});
		assert.ok(frames > 5, 'the picture behind the chat moves');
		await tile().click();
		await page.getByText('Opening Discord…').waitFor();
		const waiting = await settled();
		assert.deepEqual(waiting.cuts, [[waiting.left, waiting.top, waiting.width, waiting.height]], 'until it is up, the line under it is seen');
		await picture('opening');
		await page.evaluate(() => { window.surface.fetching = 34; window.surface.say('discord-news', { running: true, ready: false, unread: 0, dot: false, fetching: 34, trouble: null }); });
		await page.getByText('34 % of 120 MB').waitFor();
		await picture('fetching');
		await page.evaluate(() => { window.surface.fetching = null; });
		await page.evaluate(() => window.surface.up());
		const place = await settled();
		const rail = await box('.server-rail-container'), stack = await box('.chat-stack');
		assert.ok(Math.abs(place.left - (rail[0] + rail[2])) < 2, 'it begins at the rail');
		assert.ok(Math.abs(place.left + place.width - (stack[0] + stack[2])) < 2, 'and ends at the dock');
		assert.deepEqual([place.cuts, place.dim], [[], 0]);
		assert.equal(await page.locator('.composer__input').first().isVisible(), false, 'nothing underneath can be reached');
		await tile().click();
		assert.equal((await surface()).shown, false);
		assert.equal((await surface()).running, true, 'it goes on behind');
		assert.equal(await list.evaluate((part) => part.scrollTop), before, 'the same place in the conversation');
	});

	await step('the tile’s menu is seen over it, and a press beside it closes it', async () => {
		await tile().click();
		await tile().click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Close Discord' }).waitFor();
		leavesOut(await settled(), await box('[role=menu]'), 'the menu');
		await picture('menu');
		// The menu takes every click beside it, so the surface takes none and Wabi gets this one.
		assert.ok((await surface()).place.dim > 0);
		await page.mouse.click(700, 300);
		await page.locator('[role=menu]').waitFor({ state: 'detached' });
		assert.deepEqual((await settled()).cuts, []);
	});

	await step('the settings are seen over it, it is dark around them and takes no clicks', async () => {
		await page.evaluate(() => dispatchEvent(new CustomEvent('wabi:open-settings', { cancelable: true })));
		await page.locator('.settings-frame').waitFor();
		const place = await settled();
		leavesOut(place, await box('.settings-frame'), 'the settings');
		assert.ok(place.dim > 0);
		await picture('settings');
		await page.keyboard.press('Escape');
		await page.locator('.settings-frame').waitFor({ state: 'detached' });
		const after = await settled();
		assert.deepEqual([after.cuts, after.dim], [[], 0]);
	});

	await step('Wabi stands still underneath, and looks over its page only when something happened', async () => {
		const seen = await page.evaluate(async () => {
			const real = document.elementFromPoint.bind(document), frame = window.requestAnimationFrame.bind(window);
			let asked = 0, frames = 0, mine = 0, on = true;
			document.elementFromPoint = (x, y) => (asked++, real(x, y));
			window.requestAnimationFrame = (run) => (frames++, frame(run));
			const wait = (ms) => new Promise((done) => setTimeout(done, ms));
			await wait(1500);
			asked = frames = 0;
			await wait(3000);
			const still = { asked, frames };
			// A decoration that never rests, as a pointer effect is.
			const spark = document.body.appendChild(Object.assign(document.createElement('div'), { style: 'position:fixed;width:9px;height:9px;pointer-events:none' }));
			await wait(1500);
			asked = 0;
			(function move() { if (!on) return; spark.style.left = `${++mine % 500}px`; frame(move); })();
			await wait(3000);
			on = false;
			spark.remove();
			document.elementFromPoint = real;
			window.requestAnimationFrame = frame;
			return { still, spark: { asked, mine }, moving: document.getAnimations().filter((one) => one.playState === 'running' && one.effect?.target?.closest('.chat-surface, .channel-sidebar-container')).length };
		});
		console.log('      ', JSON.stringify(seen));
		assert.deepEqual(seen.still, { asked: 0, frames: 0 });
		assert.ok(seen.spark.mine > 30 && seen.spark.asked === 0, 'a decoration makes it look again and again');
		assert.equal(seen.moving, 0);
	});

	await step('a panel in the dock stands beside it, and a smaller window makes it smaller', async () => {
		const wide = await settled();
		await page.setViewportSize({ width: 1500, height: 860 });
		const larger = await settled();
		assert.ok(larger.width > wide.width && larger.pageWidth === 1500);
		await page.locator('.rail, .right-stub-strip').getByRole('button', { name: /Notes/ }).first().click();
		await page.waitForTimeout(500);
		const beside = await settled();
		const zone = await box('.right-panel-zone');
		if (beside.left + beside.width > zone[0] + 1) leavesOut(beside, zone, 'the dock');
		await picture('dock');
	});

	await step('the admin pages take its place, and behind them is Wabi', async () => {
		await page.evaluate(() => window.surface.told.length = 0);
		await page.getByRole('button', { name: 'Admin dashboard' }).click();
		await page.locator('.admin-center-stage').waitFor();
		await page.waitForTimeout(300);
		assert.equal((await surface()).shown, false, 'nothing of Discord lies over them');
		await page.locator('.admin-center-stage').locator('.admin-back-btn').click();
		await page.locator('.composer__input').waitFor();
		await page.waitForTimeout(300);
		assert.equal(await page.locator('.discord-stage').count(), 0, 'whoever asked for Wabi gets Wabi');
		assert.equal((await surface()).shown, false);
		await tile().click();
		await page.locator('.discord-stage').waitFor();
		await settled();
		assert.equal((await surface()).shown, true);
	});

	await step('a narrow window: Discord is on the page “You”, and the bar at the bottom leads back', async () => {
		await tile().click();
		await page.setViewportSize({ width: 560, height: 800 });
		await page.locator('.mobile-bottom-nav').getByRole('button', { name: /You/ }).click();
		await page.locator('.you-row').and(page.getByRole('button', { name: 'Close Discord' })).waitFor();
		await page.locator('.you-row').and(page.getByRole('button', { name: 'Discord', exact: true })).click();
		await page.locator('.discord-stage').waitFor();
		const place = await settled(), bar = await box('.mobile-bottom-nav');
		assert.ok(place.left === 0 && place.width === 560 && place.top + place.height <= bar[1] + 1, JSON.stringify([place, bar]));
		await picture('narrow');
		await page.locator('.mobile-bottom-nav').getByRole('button', { name: /Chat/ }).click();
		await page.locator('.discord-stage').waitFor({ state: 'detached' });
		await page.setViewportSize({ width: 1280, height: 860 });
		await tile().click();
		await settled();
	});

	await step('a file that arrived is said over it', async () => {
		await page.evaluate(() => window.surface.say('discord-file', { name: 'list.zip', whole: true }));
		await page.getByText('list.zip is in your downloads folder').waitFor();
		leavesOut(await settled(), await box('.w-toast'), 'the message');
		await picture('file');
		await page.evaluate(() => window.surface.say('discord-file', { name: 'film.mkv', whole: false }));
		await page.getByText("film.mkv didn't finish downloading").waitFor();
	});

	await step('a yes for the microphone can be taken back, and without one there is nothing to take', async () => {
		const back = page.getByRole('menuitem', { name: 'Forbid microphone and camera' });
		await tile().click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Close Discord' }).waitFor();
		assert.equal(await back.count(), 0);
		await page.keyboard.press('Escape');
		await page.evaluate(() => { window.surface.allowed = true; window.surface.up(); });
		await tile().click({ button: 'right' });
		await back.waitFor();
		await page.locator('.w-toast').first().waitFor({ state: 'detached' });
		await picture('take-back');
		await back.getByText("If you're in a call, it ends").waitFor();
		// A line that is too long would be cut.
		for (const language of ['en', 'es', 'th']) {
			const { discord_page: { take_back, take_back_ends } } = JSON.parse(await readFile(new URL(`../src/lib/i18n/locales/${language}.json`, import.meta.url), 'utf8'));
			for (const [part, text] of [['.menu-label', take_back], ['.menu-hint', take_back_ends]]) {
				assert.ok(await back.locator(part).evaluate((label, text) => { const was = label.textContent; label.textContent = text; const fits = label.scrollWidth <= label.clientWidth; label.textContent = was; return fits; }, text), `${language} is cut: ${text}`);
			}
		}
		await back.click();
		assert.deepEqual(await page.evaluate(() => [window.surface.allowed, window.surface.running]), [false, true]);
		await tile().click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Close Discord' }).waitFor();
		assert.equal(await back.count(), 0);
		await page.keyboard.press('Escape');
		await settled();
	});

	await step('the question for the microphone and the camera is seen over it, takes no keys, and a hand that was pressing anyway answers nothing', async () => {
		const asks = page.locator('.discord-asks'), answers = () => page.evaluate(() => window.surface.answers ?? []);
		const keys = () => page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80));
		const before = await keys();
		await page.evaluate(() => { window.surface.asks = ['audio', 'video']; window.surface.up(); });
		await asks.getByText('Discord wants to use your microphone').waitFor();
		assert.equal(await keys(), before);
		await asks.getByRole('button', { name: 'Allow' }).click();
		assert.deepEqual(await answers(), []);
		leavesOut(await settled(), await box('.discord-asks'), 'the question');
		await picture('asks');
		// Twice, as some do: the second press lands on the question for the camera and must not answer it.
		await asks.getByRole('button', { name: 'Allow' }).dblclick();
		await asks.getByText('Discord wants to use your camera').waitFor();
		assert.deepEqual(await answers(), ['audio true']);
		// Back in Wabi the question stays.
		await tile().click();
		await page.locator('.discord-stage').waitFor({ state: 'detached' });
		await page.waitForTimeout(800);
		const hidden = await asks.evaluate((part) => { const { left, top, right, bottom } = part.getBoundingClientRect(); return [[left + 8, top + 8], [right - 8, top + 8], [left + 8, bottom - 8]].filter(([x, y]) => !part.contains(document.elementFromPoint(x, y))); });
		assert.deepEqual(hidden, [], 'nothing of Wabi’s lies over it');
		await picture('asks-over-wabi');
		await asks.getByRole('button', { name: 'Not now' }).click();
		await asks.waitFor({ state: 'detached' });
		assert.deepEqual(await answers(), ['audio true', 'video false']);
		await tile().click();
		await settled();
	});

	await step('while it runs, “Close” stands under its tile and ends it', async () => {
		const close = page.locator('.rail-apart').getByRole('button', { name: 'Close Discord' });
		await close.waitFor();
		await picture('close');
		const [, , width, height] = await box('.rail-apart .discord-end');
		assert.ok(width >= 24 && height >= 24, `${width}x${height}`);
		await tile().click();
		await close.click();
		await close.waitFor({ state: 'detached' });
		const { shown, running } = await surface();
		assert.deepEqual([shown, running], [false, false]);
		await tile().click();
		await settled();
	});

	await step('“Close Discord” in its menu ends it', async () => {
		await tile().click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Close Discord' }).click();
		await page.locator('.discord-stage').waitFor({ state: 'detached' });
		const { shown, running } = await surface();
		assert.deepEqual([shown, running], [false, false]);
	});

	await step('on Wayland it asks once whether Wabi may start again, and opens nothing before', async () => {
		await page.context().close();
		page = await signedIn(true, 'chromium-after-restart');
		await tile().click();
		await page.getByText('has to restart').waitFor();
		await page.getByText('closes when Wabi restarts').waitFor();
		await page.waitForTimeout(900);
		assert.equal((await surface()).running, false);
		await picture('asks');
		await page.getByRole('button', { name: 'Restart Wabi' }).click();
		await page.getByText('couldn’t restart').or(page.getByText("couldn't restart")).first().waitFor();
		assert.equal(await page.evaluate(() => window.surface.again), true);
		await page.getByRole('button', { name: 'Open it without' }).click();
		await settled();
		assert.equal((await surface()).shown, true);
		await tile().click();
		await tile().click();
		await settled();
		assert.equal((await surface()).shown, true, 'the answer is kept');
		await tile().click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Run Discord in Chromium' }).waitFor();
		await picture('asks-menu');
	});

	await step('a system that locks Chromium out gets one honest line', async () => {
		await page.context().close();
		page = await signedIn(true, 'forbidden');
		await tile().click();
		await page.getByText('simpler engine').waitFor();
		await picture('forbidden');
		await page.locator('.discord-stage').getByRole('button', { name: 'Open Discord' }).click();
		await settled();
		assert.equal((await surface()).shown, true);
	});

	await step('after the restart Discord opens by itself, and the way back is in the menu', async () => {
		await page.context().close();
		page = await signedIn(true, 'chromium-through-x11');
		await page.evaluate(() => localStorage.setItem('check-waited', '1'));
		await page.reload();
		await page.locator('.discord-stage').waitFor();
		await settled();
		assert.equal((await surface()).shown, true);
		await tile().click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Back to Wayland' }).click();
		await page.waitForTimeout(300);
		assert.equal(await page.evaluate(() => window.surface.again), false);
	});
	assert.deepEqual(errors, []);
} finally {
	await browser.close();
	await server.stop?.();
}
console.log(failures ? `${failures} failed` : 'all good');
process.exit(failures ? 1 : 0);
