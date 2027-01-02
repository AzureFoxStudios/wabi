// The street map: it opens where it was left and asks for home the first time; a tap says what is there;
// the spot goes into a message box, and a friend who taps the link stands at the same spot.
// Real server, the app of this checkout, a made-up town. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { pretendMap, TOWN } from './pretend-map.mjs';
import { startApp } from './signed-in-page.mjs';
import { runInPage, waitForAppShell } from './smoke-shell.mjs';

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const app = await startApp(chromium, {}, ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']);
const wrong = [];
const step = async (what, act) => {
	try { await act(); console.log(`ok ${what}`); } catch (error) {
		wrong.push(what); console.error(`WRONG ${what}: ${error.message}`);
		for (const [index, page] of app.browser.contexts().flatMap((context) => context.pages()).entries()) await app.picture(page, `wrong-${what.replace(/\W+/g, '-')}-${index}`).catch(() => {});
	}
};

const card = (page) => page.locator('.street-card');
/** `page.evaluate` lost a promise of the page on GitHub (2 January 2027), see `runInPage`. */
const inPage = (page, act, argument) => runInPage(page, act, argument, { timeout: 60_000 });
const openMap = async (page) => {
	await inPage(page, async () => {
		(await import('/src/lib/layoutStore.ts')).layoutStore.closeRightPanel();
		(await import('/src/lib/mobileTabQueue.ts')).mobileTabQueue.openAddonTab('server-map');
	});
	const maps = page.locator('.map-host .maplibregl-canvas');
	// The panel beside the stage takes a moment to leave.
	let still = 0;
	for (const end = Date.now() + 60_000; still < 6; await page.waitForTimeout(100)) { still = await maps.count() === 1 ? still + 1 : 0; assert.ok(Date.now() < end, 'one map on the screen'); }
};
/** What the map keeps: the middle of it as it was left. */
const kept = (page, what) => page.evaluate((what) => JSON.parse(Object.entries(localStorage).find(([key]) => key.startsWith(`wabi:map-${what}:v1:`))?.[1] ?? 'null'), what);
const until = async (ask, says, what) => {
	let last;
	for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((next) => setTimeout(next, 100))) { last = await ask(); if (says(last)) return last; }
	assert.fail(`${what}: ${JSON.stringify(last)}`);
};
const metres = (a, [longitude, latitude]) => a ? Math.hypot((a.longitude - longitude) * 108_000, (a.latitude - latitude) * 110_574) : Infinity;
/** Presses the map this many metres from its middle, as the page it stands on would be pressed. */
const press = async (page, east = 0, north = 0, touch = false) => {
	const box = await page.locator('.map-host').boundingBox();
	const view = await kept(page, 'view');
	const scale = 156_543.034 / 2 * Math.cos(view.latitude * Math.PI / 180) / 2 ** view.zoom;
	const at = [box.x + box.width / 2 + east / scale, box.y + box.height / 2 - north / scale];
	await (touch ? page.touchscreen.tap(...at) : page.mouse.click(...at));
};
const tilt = async (page, on) => {
	const tools = page.locator('.map-bar').getByRole('button', { name: 'Map tools' });
	await tools.click();
	await page.getByRole('button', { name: on ? '3D' : '2D', exact: true }).click();
	await tools.click();
	await page.locator('.navigation-help').waitFor({ state: on ? 'visible' : 'detached' });
};
const field = (page) => page.locator('.composer:visible textarea').first();

try {
	const mira = await app.api.register('mira'), ana = await app.api.register('ana');
	const { body: made } = await app.api('/channels', { token: mira.token, body: { name: 'lunch', channel_type: 'text' } });
	const room = made.id ?? made.channel_id;
	const errors = [];
	const enter = async (person, options) => {
		const context = await app.device({ deviceScaleFactor: 1, ...options });
		const line = await pretendMap(context);
		const page = await app.tab(context, person);
		page.on('pageerror', (error) => errors.push(error.message));
		return { context, line, page };
	};
	const desk = await enter(mira), phone = await enter(ana, PHONE);

	for (const [name, { page }, touch] of [['computer', desk, false], ['phone', phone, true]]) {
		await step(`${name}: the first time it shows the world and asks for home`, async () => {
			await openMap(page);
			await card(page).getByText("Where's home?").waitFor();
			assert.equal(await card(page).getByRole('button', { name: 'Home is here' }).isDisabled(), true);
			assert.equal(await kept(page, 'view'), null, 'nothing is kept before somebody chose');
			await app.picture(page, `map-${name}-first`);
		});
		await step(`${name}: each tap comes closer, and home stays on this device`, async () => {
			const box = await page.locator('.map-host').boundingBox();
			const tap = () => (touch ? page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2) : page.mouse.click(box.x + box.width / 2, box.y + box.height / 2));
			await until(async () => { await tap(); await page.waitForTimeout(700); return card(page).getByRole('button', { name: 'Home is here' }).isEnabled(); }, Boolean, 'home can be set');
			await card(page).getByRole('button', { name: 'Home is here' }).click();
			await until(() => kept(page, 'home'), (home) => home?.zoom >= 11, 'home is kept');
			assert.equal(await card(page).count(), 0);
			await page.locator('.mark--home').waitFor();
		});
		// From here on the map stands in the made-up town.
		await page.evaluate(([longitude, latitude]) => {
			const key = Object.keys(localStorage).find((one) => one.startsWith('wabi:map-home:v1:'));
			localStorage.setItem(key.replace('map-home', 'map-view'), JSON.stringify({ latitude, longitude, zoom: 17 }));
		}, TOWN.noodles.at);
		await step(`${name}: it opens where it was left`, async () => {
			await page.reload();
			await waitForAppShell(page, { timeout: 90_000 });
			// Starting goes on for a moment, and ends on the room that was open.
			await page.waitForTimeout(2500);
			await openMap(page);
			await page.locator('.mark--home').waitFor({ state: 'attached' });
			assert.equal(await card(page).count(), 0, 'nobody is asked twice');
			await page.waitForTimeout(1500);
			assert.ok(metres(await kept(page, 'view'), TOWN.noodles.at) < 2);
			if (touch) return;
			// Moved by hand, and there again after a reload.
			const box = await page.locator('.map-host').boundingBox();
			const pull = async (way) => { const [x, y] = [box.x + 200, box.y + 200]; await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + way * 60, y, { steps: 5 }); await page.waitForTimeout(300); await page.mouse.up(); };
			await pull(1);
			const moved = await until(() => kept(page, 'view'), (view) => metres(view, TOWN.noodles.at) > 20, 'the move is kept');
			await page.reload();
			await waitForAppShell(page, { timeout: 90_000 });
			await page.waitForTimeout(2500);
			await openMap(page);
			await page.waitForTimeout(1500);
			assert.ok(metres(await kept(page, 'view'), [moved.longitude, moved.latitude]) < 1);
			await inPage(page, async ([longitude, latitude]) => (await import('/src/lib/mapSpot.ts')).askedSpot.set({ latitude, longitude, zoom: 17, name: '' }), TOWN.noodles.at);
			await until(() => kept(page, 'view'), (view) => metres(view, TOWN.noodles.at) < 2, 'back in the town');
		});
		await step(`${name}: a shop says its name, its sign and what it is`, async () => {
			await press(page, 0, 0, touch);
			await card(page).getByRole('heading', { name: TOWN.noodles.english }).waitFor();
			assert.equal(await card(page).locator('p').first().textContent(), `Restaurant · ${TOWN.noodles.name}`);
			assert.equal(await card(page).locator('p').nth(1).textContent(), 'Near Canal Road');
			await app.picture(page, `map-${name}-shop`);
			const { width } = page.viewportSize();
			for (const button of await card(page).getByRole('button').all()) {
				const box = await button.boundingBox();
				assert.ok(box.x >= 0 && box.x + box.width <= width, 'every button is on the screen');
				if (touch) assert.ok(box.height >= 43.9, `${await button.textContent()} is ${box.height} high`);
			}
		});
		await step(`${name}: a station and a street`, async () => {
			await press(page, 0, 130, touch);
			await card(page).getByRole('heading', { name: 'Old Station' }).waitFor();
			assert.equal(await card(page).locator('p').first().textContent(), 'Station');
		});
	}

	await step('computer: a street, and a spot with nothing on it', async () => {
		const { page } = desk;
		await press(page, 150, -60);
		await card(page).getByRole('heading', { name: 'Canal Road' }).waitFor();
		assert.equal(await card(page).locator('p').first().textContent(), 'Street');
		await press(page, 150, 15);
		await card(page).getByRole('heading', { name: 'This spot' }).waitFor();
		await card(page).getByText('Near Canal Road').waitFor();
	});
	await step('computer: a pin of one’s own, and taking it back', async () => {
		const { page } = desk;
		await press(page);
		await card(page).getByRole('button', { name: 'Save for me' }).click();
		await until(() => kept(page, 'waypoints'), (pins) => pins?.length === 1 && pins[0].name === TOWN.noodles.english, 'the pin is kept');
		await card(page).getByRole('button', { name: /^More for/ }).click();
		await page.getByRole('menuitem', { name: 'Remove pin' }).click();
		await until(() => kept(page, 'waypoints'), (pins) => pins?.length === 0, 'the pin is gone');
		await page.getByRole('button', { name: 'Undo' }).click();
		await until(() => kept(page, 'waypoints'), (pins) => pins?.length === 1, 'the pin is back');
	});
	for (const [name, { page, context }, touch] of [['computer', desk, false], ['phone', phone, true]]) {
		const bar = page.locator('.map-bar'), search = page.getByRole('combobox', { name: 'Search this map' });
		const tap = (button) => (touch ? button.tap() : button.click());
		const still = () => page.waitForTimeout(600);
		const ask = async (title, answer) => {
			const dialog = page.getByRole('dialog', { name: title });
			await dialog.getByRole('textbox').fill(answer);
			await dialog.getByRole('textbox').press('Enter');
			await dialog.waitFor({ state: 'detached' });
		};
		await step(`${name}: the search finds what is on the map, and tells nobody`, async () => {
			await openMap(page);
			await inPage(page, async ([longitude, latitude]) => (await import('/src/lib/mapSpot.ts')).askedSpot.set({ latitude, longitude, zoom: 17, name: '' }), TOWN.noodles.at);
			await card(page).waitFor();
			await card(page).getByRole('button', { name: 'Close' }).click();
			const asked = [];
			const hear = (request) => asked.push(decodeURIComponent(request.url()) + (request.postData() ?? ''));
			context.on('request', hear);
			await search.fill('old sta');
			await page.getByRole('option', { name: /Old Station/ }).waitFor();
			await app.picture(page, `map-${name}-search`);
			await search.press('Enter');
			await card(page).getByRole('heading', { name: 'Old Station' }).waitFor();
			assert.ok(await page.locator('.map-host').evaluate((node) => node.contains(document.activeElement)), 'the keyboard goes on from the map');
			// By what it is, and by the sign at the door.
			for (const typed of ['noodles', 'food', 'ก๋วย']) {
				await search.fill(typed);
				await page.getByRole('option', { name: /Boat Noodles/ }).waitFor();
			}
			await tap(page.getByRole('option', { name: /Boat Noodles/ }));
			await card(page).getByRole('heading', { name: TOWN.noodles.english }).waitFor();
			await card(page).getByText('Near Canal Road').waitFor();
			await search.fill('qqq');
			await page.getByText(/^Nothing called that here/).waitFor();
			const before = context.pages().length;
			if (!touch) await page.getByRole('option', { name: 'Look on Google Maps' }).hover();
			await search.press('Enter');
			await page.waitForTimeout(500);
			assert.equal(context.pages().length, before, 'Enter alone does not leave Wabi');
			await page.getByRole('button', { name: 'Clear the search' }).click();
			context.off('request', hear);
			assert.deepEqual(asked.filter((one) => /old sta|food|ก๋วย|qqq/i.test(one)), []);
		});
		await step(`${name}: a list of three spots, and how far it is`, async () => {
			await tap(bar.getByRole('button', { name: 'Saved' }));
			await tap(page.getByRole('button', { name: 'New list' }));
			await ask('Name of the list', 'Saturday');
			await card(page).getByRole('heading', { name: 'Saturday' }).waitFor();
			for (const north of [0, 130, -60]) {
				await page.evaluate(([longitude, latitude]) => import('/src/lib/mapSpot.ts').then(({ askedSpot }) => askedSpot.set({ latitude, longitude, zoom: 17, name: '' })), TOWN.noodles.at);
				await still();
				await press(page, 0, north, touch);
				await still();
				await tap(card(page).getByRole('button', { name: 'Add to Saturday' }));
				await card(page).getByRole('heading', { name: 'Saturday' }).waitFor();
			}
			const [list] = await kept(page, 'lists');
			assert.equal(list.pins.length, 3);
			// 130 metres up, and 190 down again; then first down, and up from there.
			await card(page).getByText('3 spots · 320 m in a straight line').waitFor();
			await tap(card(page).getByRole('button', { name: 'Show all' }));
			await still();
			await app.picture(page, `map-${name}-list`);
			await card(page).getByRole('button', { name: 'More for Canal Road' }).click();
			await page.getByRole('menuitem', { name: 'Move up' }).click();
			await card(page).getByText('3 spots · 250 m in a straight line').waitFor();
			// From far out the links still go to the door.
			await inPage(page, async (view) => (await import('/src/lib/mapSpot.ts')).askedSpot.set(view), { latitude: 13.7, longitude: 100.5, zoom: 5, name: '' });
			await still();
			await card(page).getByRole('button', { name: 'Close' }).click();
			await tap(card(page).getByRole('button', { name: 'Put in chat' }));
			await page.getByRole('radio', { name: 'lunch' }).check({ force: true });
			await page.locator('.w-dialog__foot').getByRole('button', { name: 'Put in chat' }).click();
			const text = await until(() => field(page).inputValue(), (text) => text.startsWith('Saturday'), 'it waits in the message box');
			assert.deepEqual([...text.matchAll(/ref=spot#[^,]+,[^,]+,(\d+)/g)].map(([, zoom]) => +zoom >= 16), [true, true, true], text);
			assert.equal(text.split('\n').filter((line) => /^\d\. \[.+\]\(.+ref=spot#/.test(line)).length, 3, text);
			await field(page).fill('');
			await openMap(page);
		});
		await step(`${name}: a spot of one’s own is found by its name`, async () => {
			await page.evaluate(([longitude, latitude]) => import('/src/lib/mapSpot.ts').then(({ askedSpot }) => askedSpot.set({ latitude, longitude, zoom: 17, name: '' })), TOWN.noodles.at);
			await still();
			await search.fill('noodles');
			await tap(page.getByRole('group', { name: 'Yours' }).getByRole('option', { name: /Boat Noodles/ }));
			await card(page).getByText('In Saturday').waitFor();
			await card(page).getByRole('button', { name: /^More for/ }).click();
			await page.getByRole('menuitem', { name: 'Rename' }).click();
			await ask('Name of the spot', 'Grandma’s');
			await card(page).getByRole('heading', { name: 'Grandma’s' }).waitFor();
			// The name somebody gave stays here; another map is asked for the sign at the door.
			const google = async () => {
				await context.route(/google\.com/, (route) => route.fulfill({ body: 'another map' }));
				await card(page).getByRole('button', { name: 'Open elsewhere' }).click();
				const [other] = await Promise.all([context.waitForEvent('page'), page.getByRole('menuitem', { name: 'Google Maps' }).click()]);
				await other.waitForURL(/google/);
				const address = decodeURIComponent(other.url());
				await other.close();
				await page.bringToFront();
				assert.match(address, /\/Boat Noodles\/@/);
			};
			// Other maps get the sign only once this one has found it.
			await card(page).getByText(/^Restaurant · /).waitFor();
			await google();
			await card(page).getByRole('button', { name: 'Close' }).click();
			await search.fill('grandma');
			await tap(page.getByRole('option', { name: /^Grandma/ }));
			await card(page).getByRole('heading', { name: 'Grandma’s' }).waitFor();
			await card(page).getByText(`Restaurant · ${TOWN.noodles.english}`).waitFor();
			await google();
			await tap(bar.getByRole('button', { name: 'Saved' }));
			await page.locator('.map-drop').getByText('Saturday').waitFor();
			await app.picture(page, `map-${name}-saved`);
			const words = await page.locator('.vector-stage').innerText();
			assert.ok(!/\b(id|slug|poi|latitude|longitude)\b/i.test(words), words);
			// The list goes and comes back; its spots stay.
			const row = page.locator('.map-drop li').filter({ hasText: 'Saturday' });
			await row.getByRole('button', { name: /Saturday/ }).first().focus();
			await page.keyboard.press('ContextMenu');
			await page.getByRole('menuitem', { name: 'Delete list' }).click();
			await until(() => kept(page, 'lists'), (lists) => lists.length === 0, 'the list is gone');
			assert.ok((await kept(page, 'waypoints')).length >= 3, 'its spots are still there');
			await page.getByRole('button', { name: 'Undo' }).click();
			await until(() => kept(page, 'lists'), (lists) => lists[0]?.pins.length === 3, 'the list is back');
		});
		await step(`${name}: measuring with two taps`, async () => {
			await page.evaluate(([longitude, latitude]) => import('/src/lib/mapSpot.ts').then(({ askedSpot }) => askedSpot.set({ latitude, longitude, zoom: 17, name: '' })), TOWN.noodles.at);
			await still();
			await tap(bar.getByRole('button', { name: 'Map tools' }));
			await app.picture(page, `map-${name}-tools`);
			await tap(page.getByRole('button', { name: 'Measure' }));
			await card(page).getByRole('heading', { name: 'Tap the first spot' }).waitFor();
			await press(page, 0, 0, touch);
			await card(page).getByRole('heading', { name: 'Tap the next one' }).waitFor();
			// Two quick taps would be a double tap, which zooms.
			await still();
			await press(page, 0, 130, touch);
			const far = await until(() => card(page).locator('h3').textContent(), (title) => / m$/.test(title), 'how far it is');
			assert.ok(Math.abs(Number.parseInt(far, 10) - 130) <= 10, far);
			await app.picture(page, `map-${name}-measure`);
			// Home's own sign is a spot like any other while somebody measures.
			const homeBefore = await kept(page, 'home');
			const moveHome = (to) => inPage(page, async (to) => (await import('/src/lib/addons/server-map/map/streetMemory.ts')).keepHome(to), to);
			await moveHome({ latitude: TOWN.noodles.at[1], longitude: TOWN.noodles.at[0], zoom: 17 });
			await tap(page.locator('.mark--home'));
			await card(page).getByRole('heading', { name: /^2[567]0 m$/ }).waitFor();
			await moveHome(homeBefore);
			await tap(card(page).getByRole('button', { name: 'Take back' }));
			await tap(card(page).getByRole('button', { name: 'Take back' }));
			await card(page).getByRole('heading', { name: 'Tap the next one' }).waitFor();
			await tap(card(page).getByRole('button', { name: 'Done' }));
			assert.equal(await card(page).count(), 0);
			if (touch) await inPage(page, async () => (await import('/src/lib/addons/server-map/map/streetMemory.ts')).keepPins([]));
		});
	}
	await step('computer: other maps get the name', async () => {
		const { page } = desk;
		await press(page);
		await card(page).getByText(/^Restaurant · /).waitFor();
		await card(page).getByRole('button', { name: 'Open elsewhere' }).click();
		const menu = page.getByRole('menu');
		await menu.getByRole('menuitem', { name: 'Google Maps' }).waitFor();
		const [other] = await Promise.all([desk.context.waitForEvent('page'), (async () => { await desk.context.route(/google\.com/, (route) => route.fulfill({ body: 'another map' })); await menu.getByRole('menuitem', { name: 'Google Maps' }).click(); })()]);
		await other.waitForURL(/google/);
		assert.match(other.url(), /google\.com\/maps\/search\/Boat%20Noodles\/@13\.756[23]\d\d,100\.501[78]\d\d,/);
		await other.close();
		await page.bringToFront();
	});
	await step('computer: the right button has the menu of the spot', async () => {
		const { page } = desk;
		const box = await page.locator('.map-host').boundingBox();
		await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
		await page.getByRole('menuitem', { name: 'Put in chat' }).waitFor();
		await app.picture(page, 'map-computer-menu');
		await page.keyboard.press('Escape');
	});
	await step('phone: into the room’s message box, and not sent', async () => {
		const { page } = phone;
		await press(page, 0, 0, true);
		await card(page).getByRole('heading', { name: TOWN.noodles.english }).waitFor();
		await card(page).getByRole('button', { name: 'Put in chat' }).tap();
		await page.getByRole('radio', { name: 'lunch' }).check({ force: true });
		await app.picture(page, 'map-phone-rooms');
		await page.locator('.w-dialog__foot').getByRole('button', { name: 'Put in chat' }).tap();
		await until(() => field(page).inputValue(), (text) => text.startsWith(`[${TOWN.noodles.english}](`), 'it waits in the message box');
		const { body } = await app.api(`/channels/${room}/messages`, { token: ana.token, method: 'GET' });
		assert.ok(!JSON.stringify(body).includes('ref=spot'), 'nothing was sent');
		await app.picture(page, 'map-phone-message-box');
		await field(page).press('Enter');
		await page.locator('.message').filter({ hasText: TOWN.noodles.english }).first().waitFor();
	});
	await step('computer: a friend taps the link and stands at the same spot', async () => {
		const { page } = desk;
		await inPage(page, async (room) => (await import('/src/lib/channelNavigation.ts')).openChannel(room), room);
		const link = page.locator('.message').getByRole('link', { name: TOWN.noodles.english }).first();
		await link.waitFor();
		assert.match(await link.getAttribute('href'), /\/c\/\?ref=spot#13\.75630,100\.50180,/);
		await link.click();
		await card(page).getByRole('heading', { name: TOWN.noodles.english }).waitFor();
		await card(page).getByText('Restaurant').waitFor();
		await until(() => kept(page, 'view'), (view) => metres(view, TOWN.noodles.at) < 60, 'the same spot');
		await app.picture(page, 'map-computer-friend');
	});
	await step('somebody else: the link opens from outside, and no server hears which spot', async () => {
		const other = await app.device({ deviceScaleFactor: 1, ...PHONE });
		await pretendMap(other);
		const asked = [];
		other.on('request', (request) => asked.push(request.url()));
		const page = await app.tab(other, ana, { at: `${app.address}/c/?ref=spot#13.75630,100.50180,17,Boat%20Noodles`, shell: false });
		await card(page).getByRole('heading', { name: TOWN.noodles.english }).waitFor({ timeout: 90_000 });
		assert.ok(!page.url().includes('13.7563'), 'the address of the page is clean again');
		assert.deepEqual(asked.filter((address) => address.includes('13.756') || address.includes('Boat')), []);
		await other.close();
	});
	await step('home goes into no link by its name, and two maps know the same home', async () => {
		const { page } = desk;
		await openMap(page);
		await inPage(page, async () => (await import('/src/lib/layoutStore.ts')).layoutStore.showMapTab());
		await until(() => page.locator('.map-host .maplibregl-canvas').count(), (maps) => maps === 2, 'two maps');
		const [longitude, latitude] = TOWN.station.at;
		await inPage(page, async (home) => (await import('/src/lib/addons/server-map/map/streetMemory.ts')).keepHome(home), { latitude, longitude, zoom: 17 });
		const stage = page.locator('.vector-stage').first();
		await stage.locator('.own-controls').getByRole('button', { name: 'Home' }).click();
		await stage.locator('.street-card').getByRole('heading', { name: 'Home' }).waitFor();
		await stage.locator('.street-card').getByText('It stays on this device.').waitFor();
		await page.waitForTimeout(2000);
		assert.equal(await stage.locator('.street-card h3').textContent(), 'Home', 'home keeps its name after the map has looked around');
		await stage.locator('.street-card').getByRole('button', { name: 'Put in chat' }).click();
		await page.getByRole('radio', { name: 'lunch' }).check({ force: true });
		await page.locator('.w-dialog__foot').getByRole('button', { name: 'Put in chat' }).click();
		const text = await until(() => field(page).inputValue(), (text) => text.includes('ref=spot#'), 'it waits in the message box');
		assert.ok(!text.toLowerCase().includes('home'), text);
		await field(page).fill('');
		await openMap(page);
		await inPage(page, async () => (await import('/src/lib/layoutStore.ts')).layoutStore.showMapTab());
		await until(() => page.locator('.mark--home:visible').count(), (signs) => signs === 2, 'home on both maps');
		await inPage(page, async () => (await import('/src/lib/addons/server-map/map/streetMemory.ts')).keepHome(null));
		await until(() => page.locator('.mark--home:visible').count(), (signs) => signs === 0, 'forgotten on both maps');
		await openMap(page);
	});
	await step('a link from an address this device cannot reach opens here', async () => {
		const { page, context } = desk;
		await inPage(page, async (room) => (await import('/src/lib/channelNavigation.ts')).openChannel(room), room);
		await field(page).fill('[the old platform](http://192.0.2.7:3000/c/?ref=spot#13.75748,100.50180,17,Old%20Station)');
		await field(page).press('Enter');
		await page.locator('.message').getByRole('link', { name: 'the old platform' }).click();
		await card(page).getByRole('heading', { name: 'Old Station' }).waitFor();
		assert.equal(context.pages().length, 1, 'no second tab');
		await openMap(page);
	});
	await step('the keyboard alone', async () => {
		const { page } = desk;
		const host = page.locator('.map-host');
		const inMap = () => host.evaluate((node) => node.contains(document.activeElement));
		await host.focus();
		await page.keyboard.press('Escape');
		await page.keyboard.press('Enter');
		await card(page).waitFor();
		await card(page).getByRole('button', { name: 'Close' }).focus();
		await page.keyboard.press('Enter');
		await card(page).waitFor({ state: 'detached' });
		assert.ok(await inMap(), 'the focus is back on the map');
		const from = await kept(page, 'view');
		await page.keyboard.press('ArrowRight');
		await until(() => kept(page, 'view'), (view) => view.longitude > from.longitude, 'an arrow moves it');
		await page.keyboard.press('ArrowLeft');
		await until(() => kept(page, 'view'), (view) => Math.abs(view.longitude - from.longitude) < 1e-6, 'and back');
		await page.keyboard.press('+');
		await until(() => kept(page, 'view'), (view) => view.zoom > from.zoom + 0.5, 'plus comes closer');
		await page.keyboard.press('-');
		await until(() => kept(page, 'view'), (view) => Math.abs(view.zoom - from.zoom) < 0.01, 'minus goes back');
		await page.keyboard.press('ContextMenu');
		await page.getByRole('menuitem', { name: 'Put in chat' }).waitFor();
		await page.keyboard.press('Escape');
		await page.getByRole('menu').waitFor({ state: 'detached' });
		assert.ok(await inMap(), 'and after the menu');
	});
	await step('phone: two fingers zoom and open no menu', async () => {
		const { page, context } = phone;
		await openMap(page);
		const box = await page.locator('.map-host').boundingBox();
		const [x, y] = [box.x + box.width / 2, box.y + 200];
		const fingers = await context.newCDPSession(page);
		const touch = (type, ...touchPoints) => fingers.send('Input.dispatchTouchEvent', { type, touchPoints });
		const before = (await kept(page, 'view')).zoom;
		await touch('touchStart', { x, y, id: 1 });
		await page.waitForTimeout(80);
		await touch('touchStart', { x, y, id: 1 }, { x: x + 60, y, id: 2 });
		await page.waitForTimeout(700);
		assert.equal(await page.getByRole('menu').count(), 0);
		for (const far of [70, 90, 120]) await touch('touchMove', { x, y, id: 1 }, { x: x + far, y, id: 2 });
		await touch('touchEnd');
		await until(() => kept(page, 'view'), (view) => view.zoom > before + 0.3, 'it came closer');
		// One finger that stays gets the menu.
		await touch('touchStart', { x, y, id: 1 });
		await page.getByRole('menuitem', { name: 'Put in chat' }).waitFor();
		await touch('touchEnd');
		await page.keyboard.press('Escape');
		await page.getByRole('menu').waitFor({ state: 'detached' });
	});
	await step('where am I: asked, refused, and without https', async () => {
		const { page, context } = desk;
		const where = page.getByRole('button', { name: 'Where am I' });
		await context.grantPermissions(['geolocation']);
		await context.setGeolocation({ latitude: TOWN.station.at[1], longitude: TOWN.station.at[0], accuracy: 40 });
		await where.click();
		await card(page).getByRole('heading', { name: 'You are here' }).waitFor();
		await card(page).getByText('Give or take 40 m').waitFor();
		await page.waitForTimeout(2000);
		assert.equal(await card(page).locator('h3').textContent(), 'You are here', 'also once the map knows what stands there');
		await app.picture(page, 'map-computer-here');
		await page.evaluate(() => { Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true }); });
		await where.click();
		await card(page).getByText(/isn't https/).waitFor();
		await press(page, 0, -130);
		await card(page).getByRole('heading', { name: 'You are here' }).waitFor();
		// Home's own sign is a spot like any other for the question, and the way home after it.
		const keepHome = (to) => inPage(page, async (to) => (await import('/src/lib/addons/server-map/map/streetMemory.ts')).keepHome(to), to);
		const middle = await kept(page, 'view');
		await keepHome({ latitude: middle.latitude, longitude: middle.longitude, zoom: 17 });
		await where.click();
		await card(page).getByText(/isn't https/).waitFor();
		await page.locator('.mark--home').click();
		await card(page).getByRole('heading', { name: 'You are here' }).waitFor();
		await page.waitForTimeout(500);
		assert.equal(await card(page).locator('h3').textContent(), 'You are here', 'the answer, and no trip home');
		await page.locator('.mark--home').click();
		await card(page).getByRole('heading', { name: 'Home' }).waitFor();
		await keepHome(null);
		await page.evaluate(() => { delete window.isSecureContext; });
		await context.clearPermissions();
	});
	await step('3D: its help lies on nothing else, however narrow the map', async () => {
		for (const { page } of [desk, phone]) {
			await openMap(page);
			const size = page.viewportSize();
			await tilt(page, true);
			for (const width of page === phone.page ? [size.width, 320] : [size.width, 1000, 900, 800]) for (const open of [true, false]) {
				await page.setViewportSize({ ...size, width });
				if (open) {
					await inPage(page, async ([longitude, latitude]) => (await import('/src/lib/mapSpot.ts')).askedSpot.set({ latitude, longitude, zoom: 17, name: 'Old Station' }), TOWN.station.at);
					await card(page).waitFor();
				} else if (await card(page).count()) await card(page).getByRole('button', { name: 'Close' }).click();
				await page.waitForTimeout(400);
				const under = await page.evaluate(() => {
					const box = document.querySelector('.navigation-help').getBoundingClientRect();
					return ['.street-card', '.maplibregl-ctrl-attrib', '.maplibregl-ctrl-group'].filter((what) => [...document.querySelectorAll(what)].some((node) => {
						const other = node.getBoundingClientRect();
						return other.width && other.left < box.right && other.right > box.left && other.top < box.bottom && other.bottom > box.top;
					}));
				});
				const hidden = open && await page.evaluate(() => {
					const card = document.querySelector('.street-card').getBoundingClientRect(), names = document.querySelector('.maplibregl-ctrl-attrib').getBoundingClientRect();
					return names.left < card.right && names.right > card.left && names.top < card.bottom && names.bottom > card.top;
				});
				assert.ok(!hidden, `${width}px wide: the card lies on the names of the map's makers`);
				await app.picture(page, `map-3d-${width}-${open ? 'card' : 'bare'}`);
				assert.deepEqual(under, [], `${width}px wide${open ? ', with a card' : ''}`);
			}
			await page.setViewportSize(size);
			await tilt(page, false);
		}
	});
	await step('nobody is offered to add a place', async () => {
		const { page } = desk;
		assert.equal(await page.getByRole('button', { name: /Add a place|New place|^Places/ }).count(), 0);
	});
	await step('a line that breaks: the map says so and comes back by itself', async () => {
		const { page, line, context } = phone;
		await openMap(page);
		line.broken = true;
		await context.setOffline(true);
		await inPage(page, async () => (await import('/src/lib/mapSpot.ts')).askedSpot.set({ latitude: 20, longitude: 60, zoom: 9, name: 'Far away' }));
		await card(page).getByRole('heading', { name: 'Far away' }).waitFor();
		await page.getByText("Parts of the map didn't load.").waitFor();
		await app.picture(page, 'map-phone-offline');
		const asked = line.asked.length;
		line.broken = false;
		await context.setOffline(false);
		await page.locator('.map-status').waitFor({ state: 'detached' });
		assert.ok(line.asked.slice(asked).some((address) => address.includes('/pretend/')), 'it asked for the missing pieces');
	});
	await step('no line at the start, and nobody says when it is back', async () => {
		const late = await app.device({ deviceScaleFactor: 1 });
		const line = await pretendMap(late);
		line.broken = true;
		const page = await app.tab(late, ana);
		await inPage(page, async ([longitude, latitude]) => (await import('/src/lib/addons/server-map/map/streetMemory.ts')).keepView({ latitude, longitude, zoom: 17 }), TOWN.noodles.at);
		await openMap(page);
		await page.getByText("The map didn't load. Check your connection.").waitFor();
		line.broken = false;
		await page.locator('.map-status').waitFor({ state: 'detached', timeout: 30_000 });
		await page.waitForTimeout(1500);
		await press(page);
		await card(page).getByRole('heading', { name: TOWN.noodles.english }).waitFor();
		await late.close();
	});
	await step('the small file that says where the pieces lie, and the signs, come a second time', async () => {
		const weak = await app.device({ deviceScaleFactor: 1 });
		const line = await pretendMap(weak);
		line.broken = /\/planet$|\/sprites\//;
		const page = await app.tab(weak, ana);
		await inPage(page, async ([longitude, latitude]) => (await import('/src/lib/addons/server-map/map/streetMemory.ts')).keepView({ latitude, longitude, zoom: 17 }), TOWN.noodles.at);
		await openMap(page);
		await page.getByText("Parts of the map didn't load.").waitFor();
		assert.ok(!line.asked.some((address) => address.includes('/pretend/')), 'nobody knows where the pieces are');
		const asked = line.asked.length;
		line.broken = false;
		// It asks again by itself too, and may be faster than this press.
		await page.locator('.map-status').getByRole('button').click({ timeout: 3000 }).catch(() => {});
		await page.locator('.map-status').waitFor({ state: 'detached' });
		await until(async () => line.asked.slice(asked), (again) => ['/planet', '/sprites/', '/pretend/'].every((one) => again.some((address) => address.includes(one))), 'it asked for all of them');
		await page.waitForTimeout(1000);
		await press(page);
		await card(page).getByRole('heading', { name: TOWN.noodles.english }).waitFor();
		await weak.close();
	});
	await step('the device says where it is before the map is there', async () => {
		const slow = await app.device({ deviceScaleFactor: 1 });
		await pretendMap(slow);
		let go, held = 0;
		const ready = new Promise((next) => { go = next; });
		await slow.route(/maplibre-gl.*\.js/, async (route) => { held += 1; await ready; await route.continue(); });
		await slow.grantPermissions(['geolocation']);
		await slow.setGeolocation({ latitude: TOWN.station.at[1], longitude: TOWN.station.at[0], accuracy: 40 });
		const page = await app.tab(slow, ana);
		await inPage(page, async () => (await import('/src/lib/mobileTabQueue.ts')).mobileTabQueue.openAddonTab('server-map'));
		await card(page).getByRole('heading', { name: "Where's home?" }).waitFor();
		await until(async () => held, (times) => times > 0, 'the map is held back');
		await card(page).getByRole('button', { name: 'Where am I' }).click();
		await card(page).getByText('Is this it?').waitFor();
		assert.equal(await page.locator('.maplibregl-canvas').count(), 0, 'no map yet');
		go();
		await page.locator('.mark--home:visible').waitFor();
		await card(page).getByRole('button', { name: 'Home is here' }).click();
		const home = await until(() => kept(page, 'home'), Boolean, 'home is kept');
		assert.ok(metres(home, TOWN.station.at) < 5, JSON.stringify(home));
		await slow.close();
	});
	await step('pins from before anybody was known come along, once', async () => {
		const { page } = desk;
		await inPage(page, async () => {
			const memory = await import('/src/lib/addons/server-map/map/streetMemory.ts');
			const before = memory.pins();
			memory.keepPins([{ id: 'own', name: 'Own', latitude: 1, longitude: 1, height: 0 }]);
			const mine = Object.keys(localStorage).find((key) => key.startsWith('wabi:map-waypoints:v1:') && /:user-\d+$/.test(key));
			const nobody = mine.replace(/user-\d+$/, 'offline');
			localStorage.setItem(nobody, JSON.stringify([{ id: 'old', name: 'Old', latitude: 2, longitude: 2, height: 0 }]));
			const names = [memory.pins(), memory.pins()].map((pins) => pins.map(({ name }) => name).join());
			const left = localStorage.getItem(nobody);
			memory.keepPins(before);
			window.__found = { names, left };
		});
		const all = await page.evaluate(() => window.__found);
		assert.deepEqual(all, { names: ['Own,Old', 'Own,Old'], left: null });
		// A guest has no number, and another name after the next connection: the pins stay where they are.
		await inPage(page, async () => {
			const memory = await import('/src/lib/addons/server-map/map/streetMemory.ts'), auth = await import('/src/lib/authSession.ts');
			const server = (await import('/src/lib/serverUrl.ts')).getServerUrl(), number = auth.getStoredDbUserId(server);
			const nobody = `wabi:map-waypoints:v1:${encodeURIComponent(server)}:offline`;
			localStorage.setItem(nobody, JSON.stringify([{ id: 'old', name: 'Old', latitude: 2, longitude: 2, height: 0 }]));
			auth.setStoredDbUserId(null, server);
			const gone = auth.getStoredDbUserId(server);
			memory.pins();
			auth.setStoredDbUserId(number, server);
			const left = localStorage.getItem(nobody);
			localStorage.removeItem(nobody);
			window.__found = { gone, left: JSON.parse(left ?? 'null')?.length, back: auth.getStoredDbUserId(server) === number };
		});
		const guest = await page.evaluate(() => window.__found);
		assert.deepEqual(guest, { gone: null, left: 1, back: true });
	});
	await step('Spanish and Thai fit', async () => {
		for (const { page } of [desk, phone]) for (const language of ['es', 'th', 'en']) {
			await app.setLanguage(page, language);
			await openMap(page);
			await inPage(page, async ([longitude, latitude]) => (await import('/src/lib/mapSpot.ts')).askedSpot.set({ latitude, longitude, zoom: 17, name: '' }), TOWN.station.at);
			await card(page).locator('.w-btn--primary').waitFor();
			const wide = await page.locator('.vector-stage').evaluate((stage) => stage.scrollWidth - stage.clientWidth);
			assert.ok(wide <= 0, `${language}: ${wide}px too wide`);
			await app.picture(page, `map-${page.viewportSize().width}-${language}`);
		}
	});
	assert.ok(![...desk.line.asked, ...phone.line.asked].some((address) => address.includes('natural_earth')), 'the painted mountains stay where they are');
	assert.deepEqual(errors, [], 'no error on any page');
	assert.deepEqual(wrong, []);
	console.log('the street map holds');
} catch (error) { await app.failed(); throw error; } finally { await app.stop(); }
