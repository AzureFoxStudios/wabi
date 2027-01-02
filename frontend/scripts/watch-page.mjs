// People who watch a video together, for the browser checks of Watch: each with a browser window of their
// own, a made-up YouTube and a line that can be cut. What one of them sends is in `sent`.
import assert from 'node:assert/strict';
import { madeUpYouTube, linkTo, playsAt } from './made-up-youtube.mjs';
import { openWorkspace } from './smoke-shell.mjs';

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks again until it is so, and gives back what it got. */
export async function until(what, look, ms = 10_000) {
	let last;
	for (const end = Date.now() + ms; Date.now() < end; await wait(50)) {
		last = await look();
		if (last) return last;
	}
	throw new Error(`Not within ${ms} ms: ${what} (last: ${JSON.stringify(last)})`);
}

/**
 * A check in parts: one that fails says so and the next one still runs, so a run names all that is wrong.
 * WATCH_ONLY="5 a,play" runs only the parts with these words in their name.
 */
export function inParts(app) {
	const only = process.env.WATCH_ONLY?.split(',');
	const wrong = [];
	return {
		async part(name, check) {
			if (only && !only.some((word) => name.includes(word))) return;
			const from = Date.now();
			try {
				await check();
				console.log(`ok     ${name} (${((Date.now() - from) / 1000).toFixed(1)} s)`);
			} catch (error) {
				wrong.push(name);
				console.log(`WRONG  ${name}: ${error.stack ?? error}`);
				const pages = app.browser.contexts().flatMap((context) => context.pages());
				for (const [index, page] of pages.entries()) await app.picture(page, `failed-${name.replace(/\W+/g, '-').slice(0, 24)}-${index}`).catch(() => {});
			}
		},
		allRight: () => assert.deepEqual(wrong, [], 'these parts failed')
	};
}

/** The line to the server. `cut()` takes it away at both ends, `mend()` lets the next one through. `rewrite` changes what the server says. */
async function lineOf(context, rewrite = (text) => text) {
	const line = { sent: [], down: false };
	const ends = new Set();
	const hear = (text) => {
		for (const packet of String(text).split('\x1e')) if (/^42\d*\[/.test(packet)) line.sent.push(JSON.parse(packet.replace(/^42\d*/, '')));
	};
	await context.routeWebSocket(/\/socket\.io\//, (near) => {
		if (line.down) return void near.close();
		const far = near.connectToServer();
		const end = () => { ends.delete(end); near.close(); far.close(); };
		ends.add(end);
		near.onMessage((message) => { hear(message); far.send(message); });
		far.onMessage((message) => near.send(typeof message === 'string' ? rewrite(message) : message));
	});
	await context.route(/\/socket\.io\/.*transport=polling/, async (route) => {
		if (line.down) return route.abort();
		if (route.request().method() === 'POST') { hear(route.request().postData()); return route.continue(); }
		const response = await route.fetch().catch(() => null);
		if (!response || line.down) return route.abort().catch(() => {});
		await route.fulfill({ response, body: rewrite(await response.text()) }).catch(() => {});
	});
	line.cut = () => { line.down = true; for (const end of [...ends]) end(); };
	line.mend = () => { line.down = false; };
	/** How often this was sent since `from`, with these words in it. */
	line.count = (event, more = {}, from = 0) => line.sent.slice(from).filter(([name, body]) => name === event && Object.entries(more).every(([key, value]) => body?.[key] === value)).length;
	return line;
}

/** To this channel, with the chat in the middle. */
export async function goTo(page, id) {
	const phone = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
	if (await phone.isVisible()) await phone.click();
	await page.locator(`[data-channel-id="${id}"]:visible`).first().click();
	await until('the channel is open', () => page.evaluate(async (id) => {
		let now;
		(await import('/src/lib/channelStore.ts')).currentChannel.subscribe((channel) => (now = channel))();
		return now === id;
	}, id));
	await openWorkspace(page, { view: 'messages', label: 'Chat' });
}

export async function watcher(app, person, { device, tab, rewrite, ...youTube } = {}) {
	const context = await app.device(device);
	const line = await lineOf(context, rewrite);
	const tube = await madeUpYouTube(context, youTube);
	const page = await app.tab(context, person, tab);
	const view = page.locator('[data-watch-view]:visible');
	const button = (name, within = view) => within.getByRole('button', { name, exact: true });
	return {
		person, page, context, line, tube, view, button,
		position: view.getByRole('slider', { name: 'Position' }),
		/** Watch in the middle, in this channel. */
		async open(channel) {
			await goTo(page, channel);
			await openWorkspace(page, { view: 'watch', label: 'Watch' });
		},
		async add(video) {
			await view.getByPlaceholder('Paste a YouTube link').fill(linkTo(video));
			await view.getByPlaceholder('Paste a YouTube link').press('Enter');
		},
		/** One of the three ways in the ⋯ menu. */
		async control(way) {
			await button('More').click();
			await page.getByRole('menuitemradio', { name: way, exact: true }).click();
		},
		calls: (name) => page.evaluate((name) => window.__yt.calls.filter(([call]) => call === name).length, name),
		/** Something the machine does, not a person. */
		machine: (what, ...more) => page.evaluate(([what, more]) => window.__yt.players[0][what](...more), [what, more]),
		set: (settings) => page.evaluate((settings) => void Object.assign(window.__yt.set, settings), settings),
		state: () => page.evaluate(() => window.__yt?.players[0]?.state ?? null),
		frames: () => page.locator('iframe[src*="youtube"]').count(),
		second: () => page.evaluate(() => window.__yt?.players[0]?.getCurrentTime() ?? null),
		plays: () => playsAt(page)
	};
}

/** How far these are from each other, in seconds. Null while one of them doesn't play. */
export async function apart(...people) {
	const at = await Promise.all(people.map((one) => one.plays()));
	return at.includes(null) ? null : Math.max(...at) - Math.min(...at);
}

/** Until they are at the same second, and still are a moment later. Each may be 0.3 s from the room's clock, one before it and one behind. */
export async function together(what, people, { within = 0.65, ms = 10_000 } = {}) {
	const from = Date.now();
	let gap;
	await until(`the same second ${what}`, async () => (gap = await apart(...people)) !== null && gap < within, ms).catch(async (error) => {
		const states = await Promise.all(people.map(async (one) => `${one.person.name}: state ${await one.state()} at ${await one.second()}`));
		throw new Error(`${error.message}; ${gap} s apart; ${states.join('; ')}`);
	});
	const took = Date.now() - from;
	await wait(700);
	gap = await apart(...people);
	assert.ok(gap !== null && gap < within, `${what}: ${gap} s apart again`);
	return took;
}
