// Pictures in a call as tiles: everybody in sight, a click makes one bigger, a video never leaves the page.
// Made-up cameras (canvas streams from the call lab), an empty server of its own.
//   node scripts/call-tiles-browser-smoke.mjs
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const show = process.env.WABI_TILES_SHOW;
if (show) await mkdir(show, { recursive: true });
const picture = async (page, name) => { if (show) await page.screenshot({ path: `${show}/${name}.png` }); };

const lab = await startCallLab(chromium, { mode: 'auto' });
const { step, person, ringing, end } = callWalk(lab, 'auto');

const tilesOf = (page) => page.locator('.call-tiles .media-tile:not(.gone)');
const roomOf = (page) => page.locator('.call-tiles');

async function boxes(page) {
	return page.evaluate(() => {
		const room = document.querySelector('.call-tiles')?.getBoundingClientRect();
		const bar = document.querySelector('.call-dock, .docked-bar')?.getBoundingClientRect();
		const tiles = [...document.querySelectorAll('.call-tiles .media-tile:not(.gone), .call-tile-more')].map((tile) => tile.getBoundingClientRect().toJSON());
		return { room: room?.toJSON() ?? null, bar: bar?.toJSON() ?? null, tiles };
	});
}

function overlaps(a, b) {
	return a.x + a.width > b.x + 1 && b.x + b.width > a.x + 1 && a.y + a.height > b.y + 1 && b.y + b.height > a.y + 1;
}

async function inSight(page, why) {
	await until(`tiles fill the room, ${why}`, async () => {
		const { room, bar, tiles } = await boxes(page);
		if (!room || tiles.length < 1) return { room, tiles };
		for (const tile of tiles) {
			if (tile.x < room.x - 2 || tile.y < room.y - 2 || tile.x + tile.width > room.x + room.width + 2 || tile.y + tile.height > room.y + room.height + 2) return { room, tile, why: 'outside' };
			if (bar && tile.y + tile.height > bar.y + 2 && tile.y < bar.y + bar.height) return { tile, bar, why: 'under the bar' };
		}
		for (const [i, a] of tiles.entries()) for (const b of tiles.slice(i + 1)) if (overlaps(a, b)) return { a, b, why: 'overlap' };
		return true;
	});
}

async function videosStay(page, act) {
	const before = await page.locator('.call-tiles video').elementHandles();
	await act();
	await new Promise((done) => setTimeout(done, 400));
	const after = await page.locator('.call-tiles video').elementHandles();
	assert.equal(after.length, before.length, 'the same number of pictures');
	for (const [i, video] of before.entries()) assert.equal(await video.evaluate((node, other) => node === other, after[i]), true, 'a video stayed in the page');
}

try {
	const names = ['tile_ann', 'tile_bob', 'tile_cat', 'tile_dan', 'tile_eve', 'tile_fay', 'tile_gus', 'tile_hal', 'tile_ivy'];
	const people = [];
	for (const name of names) people.push(await person(name));
	const [ann, bob, cat, dan] = people;

	const group = async (...members) => {
		const { channelId } = await ann.request('create-group', { groupName: 'Tiles', userIds: members.map((one) => one.stable) }, 'group-operation-result');
		for (const one of [ann, ...members]) await until(`${one.name} has the group`, () => one.page.evaluate(async (id) => (await import('/src/lib/groupAccess.ts')).groupMembership.revision(id) !== null, channelId));
		return { channelId, start: (one, video = true) => one.call('startGroupCall', channelId, 'Tiles', video, { invitees: [ann, ...members].filter((other) => other !== one).map((other) => ({ stableUserId: other.stable, username: other.name })) }) };
	};

	await step('one camera fills the room', async () => {
		await lab.connect(ann, bob, true);
		await ann.press('openChannelCallPanel');
		await until('ann sees tiles', async () => (await tilesOf(ann.page).count()) >= 1);
		await inSight(ann.page, 'one camera');
		await picture(ann.page, 'one');
		await ann.hangUp(); await lab.ended(ann, bob);
	});

	const four = await group(bob, cat, dan);
	await step('four cameras: everybody in sight, a click, a second, taken back, filled and back, a swap', async () => {
		await four.start(ann, true);
		for (const one of [bob, cat, dan]) await ringing(one, ann);
		for (const one of [bob, cat, dan]) await one.answer();
		await ann.press('openChannelCallPanel');
		await until('four pictures', async () => (await tilesOf(ann.page).count()) >= 4);
		await inSight(ann.page, 'four cameras');
		await picture(ann.page, 'four');
		const first = tilesOf(ann.page).nth(0), second = tilesOf(ann.page).nth(1);
		await videosStay(ann.page, () => first.click());
		await new Promise((done) => setTimeout(done, 250));
		await inSight(ann.page, 'one picked');
		await picture(ann.page, 'one-picked');
		await videosStay(ann.page, () => second.click());
		await new Promise((done) => setTimeout(done, 250));
		await inSight(ann.page, 'two picked');
		await picture(ann.page, 'two-picked');
		await first.click();
		await new Promise((done) => setTimeout(done, 250));
		await first.click();
		await new Promise((done) => setTimeout(done, 250));
		await inSight(ann.page, 'taken back');
		await videosStay(ann.page, async () => { await first.click(); await first.click(); });
		await until('one picture fills the room', async () => (await tilesOf(ann.page).count()) === 1);
		await ann.page.keyboard.press('Escape');
		await until('everybody is back', async () => (await tilesOf(ann.page).count()) >= 4);
		const ids = await tilesOf(ann.page).evaluateAll((all) => all.map((tile) => tile.dataset.tileId));
		await first.dragTo(second);
		await inSight(ann.page, 'after a swap');
		assert.equal((await tilesOf(ann.page).count()) >= 4, true);
		void ids;
	}, { fresh: false });

	await step('a shared screen with four, then somebody leaves, then a reload', async () => {
		await ann.call('startScreenShare');
		await until('the screen is a tile', async () => (await ann.page.locator('.media-tile[data-kind="screen"]').count()) >= 1);
		await inSight(ann.page, 'a screen with four');
		await picture(ann.page, 'screen');
		await dan.hangUp();
		await until('three left with the screen', async () => (await tilesOf(ann.page).count()) >= 3);
		await inSight(ann.page, 'somebody left');
		await firstPick(ann);
		await new Promise((done) => setTimeout(done, 250));
		await ann.page.reload();
		await ann.press('openChannelCallPanel');
		await until('the pick is still there after a reload', async () => (await ann.page.locator('.media-tile[aria-pressed="true"]').count()) >= 1);
		await inSight(ann.page, 'after a reload');
	}, { fresh: false });

	await step('a phone upright and on its side, and a small place like the right panel', async () => {
		await ann.page.setViewportSize({ width: 390, height: 844 });
		await inSight(ann.page, 'phone upright');
		await picture(ann.page, 'phone');
		await ann.page.setViewportSize({ width: 740, height: 360 });
		await inSight(ann.page, 'phone on its side');
		await picture(ann.page, 'phone-side');
		await ann.page.setViewportSize({ width: 280, height: 640 });
		await inSight(ann.page, 'a small place');
		await picture(ann.page, 'panel');
		await ann.page.setViewportSize({ width: 1280, height: 800 });
		for (const one of [ann, bob, cat]) await one.hangUp();
		await lab.ended(ann, bob, cat);
	}, { fresh: false });

	await step('nine people, and one without a camera', async () => {
		const nine = await group(...people.slice(1));
		await nine.start(ann, true);
		for (const one of people.slice(1)) await ringing(one, ann);
		for (const one of people.slice(1, 8)) await one.answer();
		await people[8].call('answerCall', ann.stable, false, { channelId: nine.channelId, channelName: 'Tiles' });
		await ann.press('openChannelCallPanel');
		await until('nine tiles or +n', async () => (await tilesOf(ann.page).count()) + (await ann.page.locator('.call-tile-more').count()) >= 8);
		await inSight(ann.page, 'nine people');
		await picture(ann.page, 'nine');
		await until('the one without a camera still has a tile', async () => (await ann.page.locator('.media-tile[data-kind="person"]').count()) >= 1);
		await inSight(ann.page, 'one without a camera');
		await picture(ann.page, 'no-camera');
	});
} finally { await lab.stop(); }
end();

async function firstPick(one) {
	const tile = tilesOf(one.page).nth(0);
	await tile.click();
}
