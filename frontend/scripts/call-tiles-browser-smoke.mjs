// The pictures of a call as tiles: everybody in sight, a click makes one bigger right where it is, and no video ever leaves its place in the page.
// Real browser pages, made-up cameras and an empty server of its own: one, two, four and nine people, a shared screen, a phone, the right panel.
//   node scripts/call-tiles-browser-smoke.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'auto', talk: true });
const { step, person, ringing, reconnects, state, end } = callWalk(lab, 'auto');
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** What is on the screen: the room, the call bar, and every tile somebody can see, in the order of the page. */
const look = (page) => page.evaluate(() => {
	const rect = (one) => { const { x, y, width, height } = one.getBoundingClientRect(); return { x, y, width, height }; };
	/** How much of the width and of the height of a camera's picture can be seen. */
	const left = (video) => {
		if (!video?.videoWidth || getComputedStyle(video).objectFit !== 'cover') return [1, 1];
		const { clientWidth, clientHeight, videoWidth, videoHeight } = video, scale = Math.max(clientWidth / videoWidth, clientHeight / videoHeight);
		return [clientWidth / (videoWidth * scale), clientHeight / (videoHeight * scale)].map((part) => Number(part.toFixed(3)));
	};
	const room = document.querySelector('.call-tiles'), bar = document.querySelector('.call-dock'), more = room?.querySelector('.more');
	if (!room || !bar) return null;
	return {
		room: rect(room), bar: rect(bar), scrolls: [room, room.closest('.call-stage')].some((one) => one.scrollHeight > one.clientHeight + 1 || one.scrollWidth > one.clientWidth + 1),
		tiles: [...room.querySelectorAll('.call-tile:not(.hidden)')].map((tile) => ({
			...rect(tile), id: tile.dataset.tileId, kind: tile.dataset.kind, name: tile.querySelector('.name > span').textContent.trim(), says: tile.querySelector('.press').ariaLabel,
			picked: tile.querySelector('.press').ariaPressed === 'true', fills: tile.classList.contains('fills'), left: left(tile.querySelector('video:not([hidden])'))
		})),
		more: more && { ...rect(more), says: more.textContent.trim() }
	};
});
/** The same once nothing moves any more. A busy machine may paint nothing for a while: what has not begun to slide yet does not stand still. */
async function calm(page) {
	let before, now;
	const sliding = () => page.evaluate(async () => {
		await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
		return Boolean(document.querySelector('.call-tiles')?.getAnimations({ subtree: true }).some((one) => ['transform', 'width', 'height'].includes(one.transitionProperty)));
	});
	await until('the tiles stand still', async () => { before = now; await wait(120); now = await sliding() ? null : await look(page); return now !== null && JSON.stringify(before) === JSON.stringify(now); });
	return now;
}
const middle = ({ x, y, width, height }) => [x + width / 2, y + height / 2], area = ({ width, height }) => width * height;
const near = (a, b, by = 2) => ['x', 'y', 'width', 'height'].every((side) => Math.abs(a[side] - b[side]) <= by);
const of = ({ tiles }, id) => tiles.find((tile) => tile.id === id);

/** Everybody is in sight: nobody outside the room or under the bar, nobody over somebody else, no face cut, nothing to scroll, and the room is used. */
async function inSight(page, count, why, { used = 0.55, behind = 0 } = {}) {
	const seen = await calm(page), { room, bar, tiles, more } = seen, all = more ? [...tiles, more] : tiles, about = `${why}: ${JSON.stringify(seen)}`;
	assert.equal(tiles.length + Number(more?.says.slice(1) ?? 0), count, `so many people, ${about}`);
	assert.equal(Number(more?.says.slice(1) ?? 0), behind, `behind the last tile, ${about}`);
	assert.ok(room.y + room.height <= bar.y + 1, `the room ends above the bar, ${about}`);
	assert.equal(seen.scrolls, false, `nothing to scroll, ${about}`);
	const even = !tiles.some(({ picked, fills }) => picked || fills);
	for (const [i, a] of all.entries()) {
		assert.ok(a.width >= 44 && a.height >= 36, `large enough to see, ${about}`);
		// All cameras here are wide ones. KEEPS_WIDTH and KEEPS_HEIGHT in callTiles.ts.
		if (a.left) assert.ok(a.left[0] > 0.49 && a.left[1] > 0.69, `of the picture of ${a.name} only ${a.left.join(' by ')} is left, ${about}`);
		// While nobody is picked the tile itself is high enough, without an empty strip beside the picture.
		if (even && a.kind === 'camera') assert.ok(a.width / a.height < 16 / 9 / 0.69, `the tile of ${a.name} is too flat, ${about}`);
		assert.ok(a.x >= room.x - 1 && a.y >= room.y - 1 && a.x + a.width <= room.x + room.width + 1 && a.y + a.height <= room.y + room.height + 1, `${a.name} is inside, ${about}`);
		for (const b of all.slice(i + 1)) assert.ok(a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1 || a.y + a.height <= b.y + 1 || b.y + b.height <= a.y + 1, `${a.name} and ${b.name} do not overlap, ${about}`);
	}
	const part = all.reduce((sum, tile) => sum + area(tile), 0) / area(room);
	assert.ok(part >= used, `the room is used: ${part.toFixed(2)}, ${about}`);
	return seen;
}

/** From now on every picture of the call is watched: whether its video leaves its place, even for a moment, and whether it plays on. */
const watchVideos = (page) => page.evaluate(() => {
	window.__watch?.seen.disconnect();
	const room = document.querySelector('.call-tiles'), watch = window.__watch = { videos: [...room.querySelectorAll('video')].filter((video) => video.srcObject), gone: [], room };
	watch.seen = new MutationObserver((changes) => { for (const { removedNodes } of changes) for (const node of removedNodes) if (node instanceof HTMLElement) watch.gone.push(...(node.matches('video') ? [node] : node.querySelectorAll('video'))); });
	watch.seen.observe(room, { childList: true, subtree: true });
	return watch.videos.length;
});
async function videosStayed(page, count) {
	await wait(600);
	const now = await page.evaluate(() => {
		const { videos, gone, room, seen } = window.__watch;
		for (const { removedNodes } of seen.takeRecords()) gone.push(...[...removedNodes].filter((node) => node.matches?.('video, :has(video)')));
		// Whether one more picture comes: on a busy machine that takes a while.
		window.__watch.played = new Set();
		for (const video of videos) video.requestVideoFrameCallback(() => window.__watch.played.add(video));
		return { room: room === document.querySelector('.call-tiles'), gone: gone.length, there: videos.filter((video) => video.isConnected).length };
	});
	assert.deepEqual(now, { room: true, gone: 0, there: count }, 'every video is where it was');
	await until(`all ${count} play on`, () => page.evaluate(() => {
		const { videos, played } = window.__watch, still = videos.filter((video) => video.paused || !played.has(video));
		return !still.length || still.map((video) => `${video.closest('.call-tile').querySelector('.press').ariaLabel}: ${video.paused ? 'paused' : 'no new picture'}, ${video.srcObject?.getVideoTracks().map(({ readyState, muted }) => `${readyState}${muted ? ', muted' : ''}`)}`);
	}));
}

const picks = (page, ids, why) => until(`picked: ${ids.join(', ') || 'nobody'}, ${why}`, async () => {
	const seen = await look(page), all = seen.tiles.filter(({ picked }) => picked).map(({ id }) => id).sort();
	return JSON.stringify(all) === JSON.stringify([...ids].sort()) || all;
});
const click = async (page, id, options) => page.mouse.click(...middle(of(await calm(page), id)), options);
const menuOf = async (page, id, act) => {
	const at = of(await calm(page), id);
	await page.mouse.move(...middle(at));
	await page.locator(`[data-tile-id="${id}"] .thing-dots`).click();
	await page.getByRole('menuitem', { name: act, exact: true }).click();
};
/** These are big, the last one the biggest, whatever was before. */
async function only(page, ...ids) {
	await page.keyboard.press('Escape');
	const big = (await calm(page)).tiles.find(({ picked }) => picked);
	if (big) await menuOf(page, big.id, 'All the same size');
	await picks(page, [], 'to begin with');
	for (const [i, id] of ids.entries()) { await click(page, id); await picks(page, ids.slice(0, i + 1), 'to begin with'); }
	return calm(page);
}
/** For so long this one is heard and not heard, some seven times a second. Says how often. */
const talks = (page, id, ms) => page.evaluate(async ({ id, ms }) => {
	const { speakingUsers } = await import('/src/lib/calling.ts');
	let times = 0;
	for (const end = Date.now() + ms; Date.now() < end; times++) { speakingUsers.set(new Set(times % 2 ? [] : [id])); await new Promise((done) => setTimeout(done, 150)); }
	return times;
}, { id, ms });
/** How often where everybody is was calculated since the last time it was asked. */
async function calculations(page) {
	const session = await page.context().newCDPSession(page);
	await session.send('Profiler.enable');
	await session.send('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
	return async () => (await session.send('Profiler.takePreciseCoverage')).result.flatMap(({ functions }) => functions).filter(({ functionName }) => functionName === 'arrangeCall').reduce((sum, { ranges }) => sum + ranges[0].count, 0);
}

try {
	/** Small pictures, so that a busy machine keeps up. What is said about a weak line takes room above the tiles, and comes and goes on such a machine.
	 *  All made-up microphones tick alike: without this the browser takes the others for an echo, and nobody is heard. */
	const ready = async (one) => {
		await one.paint('camera', { width: 320, height: 180 });
		await one.page.addStyleTag({ content: '.call-weak-line { display: none !important; }' });
		await one.page.evaluate(async () => (await import('/src/lib/mediaRuntime.ts')).setAudioProcessingMode('studio'));
		return one;
	};
	const ann = await ready(await person('tile_ann')), bob = await ready(await person('tile_bob')), cat = await ready(await person('tile_cat'));
	// He is on a phone.
	const dan = await ready(await person('tile_dan', { viewport: { width: 390, height: 844 }, touch: true }));
	const group = async (...members) => {
		const { channelId } = await ann.request('create-group', { groupName: 'Tiles', userIds: members.map((one) => one.stable) }, 'group-operation-result'), all = [ann, ...members];
		for (const one of all) await until(`${one.name} has the group`, () => one.page.evaluate(async (id) => (await import('/src/lib/groupAccess.ts')).groupMembership.revision(id) !== null, channelId));
		return { channelId, start: (one, video = true) => one.call('startGroupCall', channelId, 'Tiles', video, { invitees: all.filter((other) => other !== one).map((other) => ({ stableUserId: other.stable, username: other.name })) }) };
	};
	const pictures = (one, count) => until(`${one.name} sees ${count} pictures that play`, () => one.page.evaluate((count) => {
		const playing = [...document.querySelectorAll('.call-tiles video:not([hidden])')].filter((video) => video.videoWidth > 2).length;
		return playing === count || playing;
	}, count), 60_000);

	const nobody = async () => { for (const one of [ann, bob, cat, dan]) if ((await one.state()).inCall) await one.hangUp(); await lab.ended(ann, bob, cat, dan); };

	await step('a voice room: alone with the camera, then two, and one without a camera', async () => {
		const { body: { id } } = await lab.api('/channels', { token: ann.account.token, body: { name: 'Lounge', channel_type: 'voice' } });
		for (const one of [bob, cat]) await lab.api(`/channels/${id}/join`, { token: one.account.token, body: {} });
		await ann.enter(id); await ann.camera(); await ann.press('openChannelCallPanel');
		await pictures(ann, 1);
		const [alone] = (await inSight(ann.page, 1, 'alone', { used: 0.9 })).tiles;
		assert.deepEqual([alone.id, alone.kind, alone.name], ['local', 'camera', 'You']);
		await bob.enter(id); await bob.camera();
		await pictures(ann, 2);
		await inSight(ann.page, 2, 'two cameras', { used: 0.9 });
		await cat.enter(id);
		await until('cat has a tile', async () => (await look(ann.page))?.tiles.length === 3);
		const seen = await inSight(ann.page, 3, 'two cameras and somebody without one'), her = of(seen, cat.stable);
		assert.equal(her.kind, 'person');
		assert.match(her.says, /^tile_cat, No camera/);
		assert.ok(area(her) < area(of(seen, bob.stable)) / 3, 'without a picture the tile is small');
		// A lost line is no end of the call. Leaving is one: the next call begins anew, also right after it.
		await click(ann.page, bob.stable); await picks(ann.page, [bob.stable], 'in a voice room');
		await reconnects(ann);
		await pictures(ann, 2);
		await picks(ann.page, [bob.stable], 'after the line was lost');
		await ann.page.evaluate(async (id) => (await import('/src/lib/callSessionManager.ts')).callSessionManager.markReconnecting(id), id); // also while it is lost
		await ann.leave(id); await lab.ended(ann);
		await ann.enter(id); await ann.press('openChannelCallPanel');
		await pictures(ann, 1); // hers is off now
		await picks(ann.page, [], 'whoever left begins anew');
		for (const one of [ann, bob, cat]) await one.leave(id);
		await lab.ended(ann, bob, cat);
	});

	await step('a direct call: two', async () => {
		await lab.connect(ann, bob, true);
		await ann.press('openChannelCallPanel');
		await pictures(ann, 2);
		const { tiles } = await inSight(ann.page, 2, 'a direct call', { used: 0.9 });
		assert.deepEqual(tiles.map(({ id }) => id).sort(), ['local', bob.stable].sort());
		await ann.hangUp(); await lab.ended(ann, bob);
	});

	const four = await group(bob, cat, dan), page = ann.page;
	await step('four cameras: a click, a second one, and the biggest taken back', async () => {
		await four.start(ann);
		for (const one of [bob, cat, dan]) { await ringing(one, ann); await one.answer(); }
		await page.evaluate(async () => (await import('/src/lib/calling.ts')).openChannelCallPanel());
		await pictures(ann, 4);
		const plain = await inSight(page, 4, 'four cameras', { used: 0.9 });
		assert.ok(Math.max(...plain.tiles.map(area)) < Math.min(...plain.tiles.map(area)) * 1.1, 'nobody is big by themselves, whoever talks');
		await watchVideos(page);
		await click(page, bob.stable); await picks(page, [bob.stable], 'after a click');
		const one = await inSight(page, 4, 'one picked', { used: 0.8 });
		assert.ok(area(of(one, bob.stable)) > 1.8 * Math.max(...one.tiles.filter(({ id }) => id !== bob.stable).map(area)), 'bob is the biggest');
		assert.match(of(one, bob.stable).says, /^tile_bob, Camera.*, biggest$/);
		await click(page, cat.stable); await picks(page, [bob.stable, cat.stable], 'after a second click');
		const two = await inSight(page, 4, 'two picked', { used: 0.75 }), sizes = [cat.stable, bob.stable, 'local', dan.stable].map((id) => area(of(two, id)));
		assert.ok(sizes[0] > sizes[1] && sizes[1] > sizes[2] && sizes[1] > sizes[3], `cat, then bob, then the others: ${sizes}`);
		await click(page, cat.stable); await picks(page, [bob.stable], 'the biggest taken back');
		await menuOf(page, bob.stable, 'All the same size'); await picks(page, [], 'all the same size');
		const back = await inSight(page, 4, 'taken back', { used: 0.9 });
		for (const tile of plain.tiles) assert.ok(near(of(back, tile.id), tile), `${tile.name} sits where they sat: ${JSON.stringify([plain, back])}`);
		await videosStayed(page, 4);
	}, { fresh: false });

	await step('a double-click fills the room, and it goes back three ways', async () => {
		await watchVideos(page);
		const before = await calm(page), fills = (wanted) => until(`${wanted ? 'one picture fills' : 'everybody is in'} the room`, async () => (await look(page)).tiles.some((tile) => tile.fills) === wanted);
		const back = { 'Escape': () => page.keyboard.press('Escape'), 'another double-click': async () => page.mouse.dblclick(...middle((await look(page)).room)), 'the menu': () => menuOf(page, dan.stable, 'Show everybody again') };
		for (const [how, leave] of Object.entries(back)) {
			await page.mouse.dblclick(...middle(of(before, dan.stable)));
			await fills(true);
			const seen = await calm(page);
			assert.ok(near(of(seen, dan.stable), seen.room), `dan has the whole room: ${JSON.stringify(seen)}`);
			assert.equal(await page.evaluate(() => { const { x, y, width, height } = document.querySelector('.call-tiles').getBoundingClientRect(); return [[0.1, 0.1], [0.9, 0.5], [0.3, 0.9]].every(([a, b]) => document.elementFromPoint(x + width * a, y + height * b)?.closest('.call-tile')?.classList.contains('fills')); }), true, 'nobody is in front of it');
			await leave(); await fills(false);
			await picks(page, [], `after ${how}`); // the first click of the two picked nobody
			for (const tile of (await calm(page)).tiles) assert.ok(near(tile, of(before, tile.id)), `${tile.name} is where they were, after ${how}`);
		}
		await videosStayed(page, 4);
	}, { fresh: false });

	await step('one picture pulled onto another: the two trade places, and nobody else moves', async () => {
		await watchVideos(page);
		const pull = async (from, to, { drop = true } = {}) => {
			const seen = await calm(page), [x, y] = middle(of(seen, from)), [tx, ty] = middle(of(seen, to));
			await page.mouse.move(x, y); await page.mouse.down();
			await page.mouse.move(x + 30, y + 30); await page.mouse.move(tx, ty, { steps: 6 });
			const [hx, hy] = middle(of(await look(page), from));
			assert.ok(Math.hypot(hx - tx, hy - ty) < 3, `the picture hangs on the pointer: ${hx}, ${hy} and not ${tx}, ${ty}`);
			if (!drop) await page.keyboard.press('Escape');
			await page.mouse.up();
			return [seen, await calm(page)];
		};
		const traded = ([was, is], a, b) => { for (const { id, name } of was.tiles) assert.ok(near(of(is, id), of(was, id === a ? b : id === b ? a : id)), `${name} after ${a} and ${b} traded: ${JSON.stringify([was, is])}`); };
		traded(await pull(bob.stable, 'local'), bob.stable, 'local');
		await picks(page, [], 'after a pull'); // it is no click
		traded(await pull(cat.stable, dan.stable, { drop: false }), 'nobody', 'nobody');
		await click(page, cat.stable); await picks(page, [cat.stable], 'before a pull');
		traded(await pull(dan.stable, cat.stable), dan.stable, cat.stable);
		await picks(page, [dan.stable], 'whoever takes the big place is big');
		await menuOf(page, dan.stable, 'All the same size'); await picks(page, [], 'all the same size');
		await videosStayed(page, 4);
	}, { fresh: false });

	await step('with the keys alone', async () => {
		const seen = await calm(page), corner = seen.tiles.find(({ x, y }) => x < seen.room.x + 3 && y < seen.room.y + 3), at = () => page.evaluate(() => document.activeElement.closest('.call-tile')?.dataset.tileId ?? null);
		await page.locator(`[data-tile-id="${corner.id}"] > .press`).focus();
		await page.keyboard.press('ArrowRight');
		const right = await at();
		assert.ok(of(seen, right).x > corner.x && of(seen, right).y === corner.y, `to the right of ${corner.id} is ${right}`);
		await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowUp');
		assert.equal(await at(), corner.id, 'around the four of them');
		await page.keyboard.press('Enter'); await picks(page, [corner.id], 'Enter');
		await page.keyboard.press('Space'); await picks(page, [], 'Space on the biggest');
		await page.keyboard.press('Shift+Enter');
		await until('it fills the room', async () => of(await look(page), corner.id).fills);
		await page.keyboard.press('Escape');
		await until('everybody is back', async () => !of(await look(page), corner.id).fills);
		assert.equal(await at(), corner.id, 'and the keys are where they were');
		await page.keyboard.press('Shift+ArrowRight');
		assert.ok(near(of(await calm(page), corner.id), of(seen, right)), 'with Shift the picture itself goes there');
		await page.keyboard.press('Shift+ArrowLeft');
		await page.keyboard.press('Tab');
		assert.equal(await page.evaluate(() => document.activeElement.classList.contains('thing-dots')), true, 'Tab goes to its dots');
		await page.keyboard.press('Enter');
		await page.getByRole('menuitem', { name: 'Make biggest', exact: true }).waitFor();
		await page.keyboard.press('Escape'); await page.getByRole('menuitem').first().waitFor({ state: 'hidden' });
		await picks(page, [], 'the dots are no click on the picture');
	}, { fresh: false });

	await step('nothing is calculated while people only talk, and a click takes one go', async () => {
		await only(page);
		const made = await calculations(page);
		await made();
		// All four talk without a break here, so their frames stay on. This lets them come and go.
		const [marks] = await Promise.all([ann.markChanges(bob), talks(page, bob.stable, 4_000)]);
		assert.ok(marks > 10, `bob's frame came and went: ${marks}`);
		assert.equal(await made(), 0, `bob's frame changed ${marks} times, and everybody stays where they are`);
		await click(page, cat.stable); await picks(page, [cat.stable], 'after a click'); await calm(page);
		assert.equal(await made(), 1, 'one click, one calculation');
	}, { fresh: false });

	await step('a camera off and on, and somebody who drops out for a moment: the place and the pick stay', async () => {
		const before = await only(page, cat.stable);
		await watchVideos(page);
		// Whether there is ever neither a face nor a picture on her tile.
		await page.evaluate((id) => {
			window.__bare = 0;
			const look = () => {
				const tile = document.querySelector(`[data-tile-id="${id}"]`);
				if (tile && !tile.querySelector('.stamp') && !tile.querySelector('video:not([hidden])')?.videoWidth) window.__bare++;
				window.__looks = requestAnimationFrame(look);
			};
			look();
		}, cat.stable);
		await cat.camera();
		await until('cat has no picture', async () => of(await look(page), cat.stable)?.kind === 'person');
		const off = await inSight(page, 4, 'cat without a camera', { used: 0.5 });
		assert.equal(of(off, cat.stable).picked, true);
		await cat.camera();
		await until('cat has a picture again', async () => of(await look(page), cat.stable)?.kind === 'camera');
		await pictures(ann, 4);
		assert.equal(of(await calm(page), cat.stable).picked, true);
		await videosStayed(page, 4);
		assert.equal(await page.evaluate(() => { cancelAnimationFrame(window.__looks); return window.__bare; }), 0, 'her face stays until her picture is there');
		// Once more, in a browser that says nothing about the new picture but that it is there.
		await page.evaluate(() => {
			const quiet = window.__quiet = (event) => event.target instanceof HTMLVideoElement && event.stopImmediatePropagation();
			for (const name of ['loadedmetadata', 'resize']) window.addEventListener(name, quiet, true);
		});
		await cat.camera();
		await until('cat has no picture again', async () => of(await look(page), cat.stable)?.kind === 'person');
		await cat.camera();
		await pictures(ann, 4);
		await page.evaluate(() => { for (const name of ['loadedmetadata', 'resize']) window.removeEventListener(name, window.__quiet, true); });
		await cat.hangUp(); await lab.ended(cat);
		await until('cat is gone', async () => !of(await look(page), cat.stable));
		await inSight(page, 3, 'three are left');
		await four.start(cat);
		await until('cat is back', async () => Boolean(of(await look(page), cat.stable)?.picked), 50_000);
		await pictures(ann, 4);
		assert.deepEqual((await inSight(page, 4, 'cat is back', { used: 0.8 })).tiles.filter(({ picked }) => picked).map(({ id }) => id), [cat.stable]);
		assert.equal(before.tiles.length, 4);
		await menuOf(page, cat.stable, 'All the same size'); await picks(page, [], 'all the same size');
	}, { fresh: false });

	await step('a shared screen comes to the top by itself, whole, but not past somebody who was picked', async () => {
		await only(page); await watchVideos(page);
		await bob.paint('screen', { width: 1600, height: 900 });
		await bob.call('startScreenShare');
		const screen = `${bob.stable}:screen`;
		await until('the screen is there', async () => of(await look(page), screen)?.kind === 'screen');
		await pictures(ann, 5);
		const seen = await inSight(page, 5, 'a screen and four people', { used: 0.7 }), others = seen.tiles.filter(({ id }) => id !== screen);
		assert.ok(area(of(seen, screen)) > 2 * Math.max(...others.map(area)), 'the screen is the biggest');
		assert.equal(of(seen, screen).says, "tile_bob's Screen", 'nobody picked it, and nobody is told so');
		const cut = await page.locator(`[data-tile-id="${screen}"] video`).evaluate((video) => ({ fit: getComputedStyle(video).objectFit, shape: video.videoWidth / video.videoHeight, tile: video.clientWidth / video.clientHeight }));
		assert.equal(cut.fit, 'contain');
		assert.ok(Math.abs(cut.shape / cut.tile - 1) < 0.08, `nothing around it: ${JSON.stringify(cut)}`);
		await click(page, dan.stable); await picks(page, [dan.stable], 'beside a screen');
		const picked = await inSight(page, 5, 'dan before the screen', { used: 0.65 });
		assert.ok(area(of(picked, dan.stable)) > area(of(picked, screen)), 'who was picked goes before the screen');
		assert.ok(area(of(picked, screen)) > area(of(picked, cat.stable)), 'and the screen before the others');
		assert.match(of(picked, dan.stable).says, /, biggest$/);
		assert.equal(of(picked, screen).says, "tile_bob's Screen");
		await videosStayed(page, 4);
	}, { fresh: false });

	await step('the page is loaded again: back in the call, whoever was big still is', async () => {
		await only(page, dan.stable);
		await page.reload(); await ann.ready(); await ready(ann);
		await four.start(ann);
		await ann.press('openChannelCallPanel');
		await picks(page, [dan.stable], 'after a reload');
		await pictures(ann, 5);
		await inSight(page, 5, 'after a reload', { used: 0.6 });
	}, { fresh: false });

	await step('beside an open panel, in a narrow window, and in a low one', async () => {
		const panel = (open) => page.evaluate(async (open) => { const right = await import('/src/lib/layoutStoreRightPanel.ts'); if (open) right.openRightPanel('scratchpad', { pin: true }); else right.closeRightPanel(); }, open);
		await panel(false);
		const wide = (await inSight(page, 5, 'without the right panel', { used: 0.5 })).room.width;
		await panel(true);
		await until('the panel takes its room', async () => { const { room } = await look(page); return room.width < wide - 150 || room.width; });
		await inSight(page, 5, 'beside the right panel', { used: 0.5 });
		for (const who of [[dan.stable], []]) {
			await only(page, ...who);
			for (const [width, height] of [[1600, 1000], [740, 500], [320, 720], [1280, 800]]) {
				await page.setViewportSize({ width, height });
				await inSight(page, 5, `${width} by ${height}, ${who.length} picked`, { used: 0.4 });
			}
		}
		await bob.call('stopScreenShare');
		await until('the screen is gone', async () => (await look(page)).tiles.length === 4);
	}, { fresh: false });

	await step('on a phone: a tap picks, a long press has the menu, Move and a tap trade two places', async () => {
		const phone = dan.page;
		await dan.press('openChannelCallPanel');
		await pictures(dan, 4);
		const plain = await inSight(phone, 4, 'a phone, upright', { used: 0.8 });
		await watchVideos(phone);
		await phone.touchscreen.tap(...middle(of(plain, ann.stable))); await picks(phone, [ann.stable], 'after a tap');
		await inSight(phone, 4, 'a phone, one picked', { used: 0.7 });
		await phone.touchscreen.tap(...middle(of(await calm(phone), ann.stable))); await picks(phone, [], 'after a second tap');
		const finger = await phone.context().newCDPSession(phone), hold = async (id, act) => {
			const [x, y] = middle(of(await calm(phone), id));
			await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
			await phone.getByRole('menuitem', { name: act, exact: true }).waitFor();
			await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
			await phone.getByRole('menuitem', { name: act, exact: true }).tap();
		};
		await hold(ann.stable, 'Move');
		await phone.getByText('Now press the picture to trade places with').waitFor();
		const was = await calm(phone);
		await phone.touchscreen.tap(...middle(of(was, bob.stable)));
		await until('ann and bob traded places', async () => { const now = await look(phone); return near(of(now, ann.stable), of(was, bob.stable)) && near(of(now, bob.stable), of(was, ann.stable)); });
		assert.equal(await phone.getByText('Now press the picture').count(), 0);
		await picks(phone, [], 'trading is no pick');
		await hold(cat.stable, 'Fill the window');
		await until('cat fills the phone', async () => of(await look(phone), cat.stable).fills);
		await phone.touchscreen.tap(...middle((await calm(phone)).room));
		await until('everybody is back', async () => !of(await look(phone), cat.stable).fills);
		await videosStayed(phone, 4);
		for (const [width, height] of [[740, 360], [844, 390], [667, 375], [915, 412]]) {
			await phone.setViewportSize({ width, height });
			await inSight(phone, 4, `a phone on its side, ${width} by ${height}`, { used: 0.6 });
			await phone.setViewportSize({ width: 390, height: 844 }); await calm(phone); // it is turned from there
		}
		await nobody();
	}, { fresh: false });

	/** As many people as this cannot come for real: they are put on the list of a voice room, some with a painted camera. */
	const guests = (id, count, cameras) => page.evaluate(async ({ id, count, cameras }) => {
		const { voiceChannelMembers } = await import('/src/lib/presenceStore.ts'), { wabidbRemoteVideoSessions } = await import('/src/lib/pictureStreams.ts');
		const own = (list) => list.filter(({ userId }) => !userId.startsWith('user-9000'));
		window.__canvas ??= Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
		const pen = window.__canvas.getContext('2d'); let hue = 0;
		window.__drawing ??= setInterval(() => { pen.fillStyle = `hsl(${hue++} 50% 40%)`; pen.fillRect(0, 0, 320, 180); }, 100);
		wabidbRemoteVideoSessions.update((all) => new Map(all).set(id, new Map(Array.from({ length: cameras }, (_, i) => [`user-9000${i}:camera`, window.__canvas.captureStream(5)]))));
		voiceChannelMembers.update((rooms) => ({ ...rooms, [id]: [...own(rooms[id] ?? []), ...Array.from({ length: count }, (_, i) => ({ userId: `user-9000${i}`, username: `guest ${i}`, isMuted: false, isListeningOnly: i >= cameras }))] }));
	}, { id, count, cameras });

	await step('a camera that stands still is noticed, also while somebody else talks', async () => {
		const { body: { id } } = await lab.api('/channels', { token: ann.account.token, body: { name: 'Still', channel_type: 'voice' } });
		await nobody();
		await ann.enter(id); await ann.camera(); await ann.press('openChannelCallPanel');
		await guests(id, 3, 2); await pictures(ann, 3);
		await page.evaluate(() => { clearInterval(window.__drawing); window.__drawing = undefined; }); // from now on no new picture comes from the two
		const talked = talks(page, 'user-90002', 12_000);
		await until('both have a face in place of the last picture', () => page.evaluate(() => [0, 1].every((i) => { const tile = document.querySelector(`[data-tile-id="user-9000${i}"]`); return tile.querySelector('video').hidden && tile.querySelector('.stamp'); })), 10_000);
		assert.ok(await talked > 40, 'somebody talked all the time');
		await guests(id, 3, 2); await pictures(ann, 3);
		await ann.leave(id); await lab.ended(ann);
	});

	await step('a screen in a LiveKit room: nothing of it comes before View, and Stop ends it', async () => {
		const { body: { id } } = await lab.api('/channels', { token: ann.account.token, body: { name: 'Relay', channel_type: 'voice' } });
		await lab.api(`/channels/${id}/join`, { token: bob.account.token, body: {} });
		await nobody();
		// No LiveKit server runs here. This is as much of its library as callingLivekit.ts asks for.
		await page.route(/livekit-client/, (route) => route.fulfill({ contentType: 'text/javascript', body: `
			export const RoomEvent = new Proxy({}, { get: (_, name) => name });
			export class Room {
				remoteParticipants = new Map(); heard = {};
				localParticipant = { setMicrophoneEnabled: async () => {}, setCameraEnabled: async () => {} };
				constructor() { window.__livekit = this; }
				on(what, act) { (this.heard[what] ??= []).push(act); return this; }
				say(what, ...about) { for (const act of this.heard[what] ?? []) act(...about); }
				async connect() {} async disconnect() {}
			}` }));
		await page.route(/api\/media\/livekit\/token/, (route) => route.fulfill({
			headers: { 'access-control-allow-origin': route.request().headers().origin ?? '*', 'access-control-allow-credentials': 'true' },
			json: { url: 'ws://nowhere.invalid', token: 'none', source: 'origin', canPublish: false, canPublishMicrophone: false }
		}));
		await ann.enter(id); await bob.enter(id); await bob.camera(); await ann.press('openChannelCallPanel');
		await pictures(ann, 1);
		await page.evaluate(async ({ id, bob }) => {
			await (await import('/src/lib/callingLivekit.ts')).connectLivekitSfu(id, 'tile_ann');
			const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), pen = canvas.getContext('2d'); let hue = 0;
			window.__painting = setInterval(() => { pen.fillStyle = `hsl(${hue++} 60% 50%)`; pen.fillRect(0, 0, 640, 360); }, 100);
			const mediaStreamTrack = canvas.captureStream(10).getVideoTracks()[0], room = window.__livekit, asked = window.__asked = [];
			const one = { identity: `user:${bob.replace('user-', '')}:signin:a:device:b`, name: 'tile_bob' }, screen = {
				source: 'screen_share', isSubscribed: false,
				setSubscribed(wanted) { this.isSubscribed = wanted; asked.push(wanted); if (!wanted) room.say('TrackUnsubscribed', { mediaStreamTrack }, screen, one); }
			};
			one.trackPublications = new Map([['screen', screen]]);
			window.__arrives = () => room.say('TrackSubscribed', { mediaStreamTrack }, screen, one);
			room.say('ParticipantConnected', one);
		}, { id, bob: bob.stable });
		const screen = `${bob.stable}:screen`, tile = page.locator(`[data-tile-id="${screen}"]`), asked = () => page.evaluate(() => window.__asked);
		const view = tile.getByRole('button', { name: 'View', exact: true }), stop = tile.getByRole('button', { name: 'Stop viewing', exact: true });
		await until('the screen has a tile', async () => of(await look(page), screen)?.kind === 'screen');
		await view.waitFor({ timeout: 5_000 });
		await inSight(page, 3, 'a screen nobody asked for yet', { used: 0.5 });
		assert.deepEqual(await asked(), [], 'nothing is downloaded');
		for (const size of [{ width: 320, height: 720 }, { width: 740, height: 360 }, { width: 1280, height: 800 }]) {
			await page.setViewportSize(size); await calm(page);
			await view.click({ trial: true }); // it can be pressed: nothing lies over it, and it is not cut off
		}
		await view.click();
		await tile.getByText('Connecting to the screen…').waitFor();
		assert.equal(await view.isDisabled(), true);
		await picks(page, [], 'View is no click on the tile');
		await page.evaluate(() => window.__arrives());
		await pictures(ann, 2);
		assert.equal(await view.count(), 0);
		const [key, dots] = await Promise.all([stop, tile.locator('.thing-dots')].map((one) => one.boundingBox()));
		assert.ok(key.x + key.width <= dots.x, 'Stop lies beside the dots');
		await stop.click();
		await view.waitFor();
		await pictures(ann, 1);
		assert.deepEqual(await asked(), [true, false]);
		await page.evaluate(() => clearInterval(window.__painting));
		for (const one of [ann, bob]) await one.leave(id);
		await lab.ended(ann, bob);
		await page.unroute(/livekit-client/); await page.unroute(/api\/media\/livekit\/token/);
	});

	await step('a hundred who only listen: four cameras stay in sight, "+n" has all the names, and it stays quick', async () => {
		const { body: { id } } = await lab.api('/channels', { token: ann.account.token, body: { name: 'Hall', channel_type: 'voice' } });
		await nobody();
		await ann.enter(id); await ann.camera(); await ann.press('openChannelCallPanel');
		await pictures(ann, 1);
		const crowd = (count, cameras) => guests(id, count, cameras);
		const session = await page.context().newCDPSession(page);
		/** The longest time the page did not answer, on a computer as fast as this one and on one a quarter as fast. The best of three: others work on this machine too. */
		const busy = async (act) => {
			const worst = [];
			for (const rate of [1, 4]) {
				await session.send('Emulation.setCPUThrottlingRate', { rate });
				const tries = [];
				for (let i = 0; i < 3; i++) {
					await page.evaluate(() => { window.__long = [0]; window.__note = (all) => window.__long.push(...all.map(({ duration }) => duration)); window.__longest = new PerformanceObserver((list) => window.__note(list.getEntries())); window.__longest.observe({ type: 'longtask' }); });
					await act(); await wait(600); await calm(page);
					tries.push(Math.round(await page.evaluate(() => { window.__note(window.__longest.takeRecords()); window.__longest.disconnect(); return Math.max(...window.__long); })));
				}
				worst.push(Math.min(...tries));
			}
			await session.send('Emulation.setCPUThrottlingRate', { rate: 1 });
			return worst;
		};
		const resize = async () => { for (let width = 1280; width >= 1000; width -= 20) { await page.setViewportSize({ width, height: 800 }); await wait(16); } await page.setViewportSize({ width: 1280, height: 800 }); };
		for (const [count, cameras, what] of [[103, 3, 'four cameras and a hundred who listen'], [24, 24, 'twenty-five cameras']]) {
			await crowd(count, cameras); await pictures(ann, cameras + 1);
			const seen = await calm(page);
			assert.equal(seen.tiles.filter(({ kind }) => kind === 'camera').length, cameras + 1);
			await inSight(page, count + 1, what, { used: 0.5, behind: Number(seen.more?.says.slice(1) ?? 0) });
			const pressed = () => look(page).then((now) => of(now, 'user-90001').picked), clicks = await busy(async () => {
				const was = await pressed();
				await click(page, 'user-90001');
				await until('the click is done', async () => await pressed() !== was);
			}), sizes = await busy(resize);
			console.log(`        ${what}: a click keeps the page busy for ${clicks.join(' / ')} ms, a window that changes its size ${sizes.join(' / ')} ms (this machine / a quarter of it)`);
			await inSight(page, count + 1, `${what}, after it`, { used: 0.5, behind: Number((await calm(page)).more?.says.slice(1) ?? 0) });
			assert.ok(clicks[0] < 400 && sizes[0] < 400, 'the page goes on answering');
		}
		await crowd(103, 3); await pictures(ann, 4);
		// Somebody without a camera fills the window, and then there is no place for them any more among the others.
		const listener = (await calm(page)).tiles.filter(({ kind }) => kind === 'person').at(-1);
		await page.mouse.dblclick(...middle(listener));
		await until('the listener fills the room', async () => of(await look(page), listener.id)?.fills);
		await page.setViewportSize({ width: 390, height: 700 });
		const filled = await calm(page);
		assert.ok(of(filled, listener.id)?.fills && near(of(filled, listener.id), filled.room), `the listener still fills the room: ${JSON.stringify(filled)}`);
		await page.mouse.click(...middle(filled.room));
		await until('everybody is back, and the listener behind "+n"', async () => { const now = await look(page); return now.more !== null && !of(now, listener.id); });
		const small = await calm(page), behind = Number(small.more.says.slice(1));
		assert.ok(behind > 20, `most of them are behind "+${behind}"`);
		await inSight(page, 104, 'a hundred in a narrow window', { used: 0.5, behind });
		await page.locator('.more-key').click();
		const names = page.getByRole('menuitem');
		assert.equal(await names.count(), behind);
		const last = (await names.last().innerText()).trim();
		await names.last().click();
		await until(`${last} has a tile of their own, and is big`, async () => (await look(page)).tiles.some(({ name, picked }) => name === last && picked));
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.evaluate(() => clearInterval(window.__drawing));
		await ann.leave(id); await lab.ended(ann);
	});

	await step('nine people, one of them without a camera', async () => {
		await nobody(); await ready(ann);
		const more = [];
		for (const name of ['tile_eve', 'tile_fay', 'tile_gus', 'tile_hal', 'tile_ivy']) more.push(await ready(await person(name, { viewport: { width: 500, height: 400 } })));
		const all = [bob, cat, dan, ...more], ivy = more.at(-1), nine = await group(...all);
		await nine.start(ann);
		for (const one of all) { await ringing(one, ann); await one.answer(); }
		for (const one of all) await state(one, { inCall: true }, 'after answering');
		await ann.press('openChannelCallPanel');
		await pictures(ann, 9);
		await inSight(page, 9, 'nine cameras', { used: 0.8 });
		// Until a group call has all its connections the camera key does nothing (captureCallMediaScope in calling_impl_core.ts), so ivy presses again.
		await until('the camera of ivy is off', async () => { if (!(await ivy.state()).videoOff) await ivy.camera(); return (await ivy.state()).videoOff; });
		await until('ivy has no picture', async () => { const tile = of(await look(page), ivy.stable); return tile?.kind === 'person' || tile; });
		const seen = await inSight(page, 9, 'eight cameras and one without', { used: 0.7 });
		assert.ok(area(of(seen, ivy.stable)) < Math.min(...seen.tiles.filter(({ kind }) => kind === 'camera').map(area)), 'without a picture the tile is the smallest');
		await watchVideos(page);
		await click(page, more[1].stable); await picks(page, [more[1].stable], 'one of nine');
		await inSight(page, 9, 'one of nine picked', { used: 0.6 });
		await videosStayed(page, 8);
	}, { limit: 300 });
} finally { await lab.stop(); }
end();
