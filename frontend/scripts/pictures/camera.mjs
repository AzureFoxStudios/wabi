// Takes a sharp picture of a part of the page and puts one or two of them into a WebP file. The browser
// writes the WebP itself, so nothing has to be installed for it.
import assert from 'node:assert/strict';
import { PICTURE_LIMIT } from '../../../scripts/changes.mjs';

/** The browser draws this many points for one CSS pixel. The file gets fewer when the part is large. */
export const SHARP = 3;
/** So much of the page stands around the part. What's new shows a picture at most 520 × 320, and cuts one of a headline to 16:9. */
export const MARGIN = 20, SMALLEST = { width: 420, height: 236 }, WIDEST = 2;

/** From `wished` pixels outside the part, the nearest place where the edge cuts through or touches the fewest words, pictures and buttons, and where no narrow strip of the area beside it stays. */
function quietPlace(wished, room, things, areas) {
	let best = { cost: Infinity };
	for (let at = Math.max(0, wished - 60); at <= Math.min(room, wished + 24); at++) {
		const cost = things.filter(([near, far]) => near < at && at < far + 4).length * 2 + areas.filter(([near, far]) => near > -2 && near < at && at < Math.min(far, near + 40)).length;
		const off = Math.abs(at - wished);
		if (cost < best.cost || (cost === best.cost && off < best.off)) best = { cost, off, at };
	}
	return best.at ?? room;
}

/** From where to where all parts together go. */
const hull = (parts) => ({
	from: { x: Math.min(...parts.map((part) => part.x)), y: Math.min(...parts.map((part) => part.y)) },
	to: { x: Math.max(...parts.map((part) => part.x + part.width)), y: Math.max(...parts.map((part) => part.y + part.height)) }
});

/**
 * The rectangle to cut out, in CSS pixels: around all parts, with a margin, and with more above and below a strip where the page has room.
 * `around` is what `lookAround` found: the edges do not run through it if they can help it. `widest`: so many times as wide as high at the most.
 */
export function cutOut(parts, view, margin = MARGIN, around = { things: [], areas: [] }, widest = WIDEST) {
	const { from, to } = hull(parts), width = Math.max(to.x - from.x + 2 * margin, SMALLEST.width);
	const size = { x: width, y: Math.max(to.y - from.y + 2 * margin, SMALLEST.height, Math.min(width, view.width) / widest) };
	const room = { x: view.width, y: view.height }, length = { x: 'width', y: 'height' };
	const wished = (axis) => {
		const fits = Math.min(Math.round(size[axis]), room[axis]);
		const start = Math.round(Math.min(Math.max(0, (from[axis] + to[axis] - fits) / 2), room[axis] - fits));
		return [start, start + fits];
	};
	const cut = { x: wished('x'), y: wished('y') };
	for (const axis of ['y', 'x', 'y', 'x']) {
		const other = axis === 'x' ? 'y' : 'x', [start, end] = wished(axis);
		const near = (list) => list.filter((one) => one[other] < cut[other][1] && one[other] + one[length[other]] > cut[other][0]);
		const before = (one) => [from[axis] - one[axis] - one[length[axis]], from[axis] - one[axis]], after = (one) => [one[axis] - to[axis], one[axis] + one[length[axis]] - to[axis]];
		const things = near(around.things), areas = near(around.areas);
		cut[axis] = [
			start >= from[axis] ? start : Math.ceil(from[axis] - quietPlace(Math.round(from[axis] - start), Math.floor(from[axis]), things.map(before), areas.map(before))),
			end <= to[axis] ? end : Math.floor(to[axis] + quietPlace(Math.round(end - to[axis]), Math.floor(room[axis] - to[axis]), things.map(after), areas.map(after)))
		];
	}
	return { x: cut.x[0], y: cut.y[0], width: cut.x[1] - cut.x[0], height: cut.y[1] - cut.y[0] };
}

/** What the edges of the picture could cut through: every word, picture and button in the window, and the areas beside the parts. */
const lookAround = (page, parts) => page.evaluate((parts) => {
	const box = ({ x, y, width, height }) => ({ x, y, width, height });
	const shown = ({ x, y, width, height }) => width > 1 && height > 1 && x < innerWidth && y < innerHeight && x + width > 0 && y + height > 0;
	const visible = (node) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true });
	const things = [...document.querySelectorAll('img, svg, video, canvas, iframe, button, [role="button"], input, textarea, select')].filter(visible).map((node) => box(node.getBoundingClientRect()))
		.filter(({ width, height }) => Math.min(width, height) >= 12); // the bare edges one drags to make a panel wider are thinner
	const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	for (const range = document.createRange(); words.nextNode();) {
		if (!words.currentNode.data.trim() || !visible(words.currentNode.parentElement)) continue;
		range.selectNodeContents(words.currentNode);
		things.push(...[...range.getClientRects()].map(box));
	}
	const areas = [];
	for (const { x, y, width, height } of parts) {
		for (let node = document.elementFromPoint(x + width / 2, y + height / 2); node && node !== document.body; node = node.parentElement) {
			for (const beside of node.parentElement?.children ?? []) if (beside !== node) areas.push(box(beside.getBoundingClientRect()));
		}
	}
	return { things: things.filter(shown), areas: areas.filter(shown) };
}, parts);

/** What stands there while something else is on its way. */
const BUSY = '#wabi-boot-shell, .still-pending, .lazy-panel-placeholder, .companion-loading, .w-loadline, .w-skeleton, .w-skel, .skeleton, .loading-spinner, .sync-bar-top, .sync-label, .message-opening, [aria-busy="true"]';
const underWay = new WeakMap();

/** Counts what the pages of this context are loading, for `settle`. Before the first page opens. */
export function watchLoading(context) {
	const requests = new Set();
	underWay.set(context, requests);
	context.on('request', (request) => { if (request.resourceType() !== 'eventsource' && !request.url().includes('/socket.io/')) requests.add(request); });
	for (const end of ['requestfinished', 'requestfailed']) context.on(end, (request) => requests.delete(request));
	// When the answer is a no, the app often doesn't read the rest of it, and then the browser never calls it finished.
	context.on('response', (response) => { if (!response.ok()) requests.delete(response.request()); });
}

/** Waits until nothing loads and nothing moves for a moment, except what never ends. After a while it says what still does, and goes on. */
export async function settle(page, { patience = 20_000, say = console.log } = {}) {
	const requests = underWay.get(page.context()) ?? new Set();
	let before, now;
	for (let still = 0, end = Date.now() + patience; still < 6 && Date.now() < end; still = now === before ? still + 1 : 0) {
		before = now;
		await page.waitForTimeout(100);
		now = [...requests].map((request) => `loading ${request.url()}`)[0] ?? await page.evaluate((busy) => {
			const shown = (node) => { const box = node.getBoundingClientRect(); return box.width > 0 && box.bottom > 0 && box.top < innerHeight && node.checkVisibility({ visibilityProperty: true }); };
			const waiting = [...document.querySelectorAll(busy)].find(shown);
			if (waiting) return `waiting at ${waiting.id || waiting.className || waiting.tagName}`;
			// While the link to an upload is on its way, a picture of one point stands in for it.
			const picture = [...document.images].find((image) => shown(image) && (!image.complete || image.naturalWidth === 1));
			if (picture) return `waiting for the picture ${picture.alt}`;
			if (document.fonts.status === 'loading') return 'loading fonts';
			const moving = document.getAnimations().find((one) => one.playState === 'running' && one.effect?.getComputedTiming().endTime !== Infinity);
			if (moving) return `moving ${moving.animationName ?? moving.transitionProperty ?? ''}`;
			return document.body.innerHTML.length; // a change in there shows as another number
		}, BUSY);
		if (typeof now === 'string') before = undefined;
	}
	if (now !== before) say(`  The page does not come to rest (${now}). The picture is taken anyway.`);
	const broken = await page.evaluate(() => [...document.fonts].filter((font) => font.status === 'error').map((font) => `${font.family} ${font.weight}`));
	assert.deepEqual(broken, [], 'These fonts did not load, so the picture would show other ones');
}

/** What the steps gave back, as rectangles on the page. */
async function boxesOf(parts) {
	const boxes = [];
	for (const part of parts) {
		const box = typeof part?.boundingBox === 'function' ? await part.boundingBox() : part;
		assert(box?.width && box?.height, `There is nothing to see at ${part}`);
		boxes.push(box);
	}
	return boxes;
}

/** The page the parts are on: the steps may have gone to somebody else's, with `visit`. */
export function pageOf(given, first) {
	const pages = new Set([given].flat().map((part) => typeof part?.page === 'function' ? part.page() : typeof part?.viewportSize === 'function' ? part : first));
	assert.equal(pages.size, 1, 'These parts are on the pages of different people. One picture shows one page.');
	return [...pages][0];
}

/** How much of a part people see where it stands, how high that place is (the window, or the list that scrolls it), and how much lies under something else. */
const sightOf = (part) => part.evaluate((node) => new Promise((tell) => {
	let solid = Number(node.checkVisibility({ visibilityProperty: true })), top = 0, bottom = innerHeight;
	for (let one = node; one; one = one.parentElement) {
		const look = getComputedStyle(one);
		solid *= look.opacity;
		if (one === node || look.overflowY === 'visible') continue;
		const box = one.getBoundingClientRect();
		top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom);
	}
	new IntersectionObserver(([{ boundingClientRect: all, intersectionRect: seen }], watcher) => {
		watcher.disconnect();
		// What answers at a point of the part is the part, something in it or something around it. Anything else lies over it.
		const free = (x, y) => { const there = document.elementFromPoint(seen.x + x * seen.width, y); return !there || node.contains(there) || there.contains(node); };
		const across = [0.1, 0.3, 0.5, 0.7, 0.9], row = (y) => across.filter((x) => !free(x, y)).length / across.length, up = Math.min(4, seen.height / 2);
		tell({
			solid, place: bottom - top, high: seen.height / all.height, wide: seen.width / all.width,
			covered: across.reduce((sum, y) => sum + row(seen.y + y * seen.height), 0) / across.length, topped: bottom - top < innerHeight && row(seen.y + up) > 0
		});
	}).observe(node);
}));

/** What the picture would not show, although the steps gave it back. */
function checkSights(parts, sights, say) {
	for (const [at, { solid, high, wide, covered }] of sights.entries()) {
		const share = Math.round(100 * high * wide);
		assert(solid >= 0.1, `Nobody sees ${parts[at]} now. If it only shows under the mouse, go there first: await page.locator('…').hover()`);
		assert(share >= 5, `${parts[at]} is not on the picture: ${parts.length > 1 ? 'these parts are too far from each other. Show the place where the change is' : 'what stands around it hides it'}.`);
		assert(covered < 0.9, `Something lies over ${parts[at]}. Close it first, or give back what lies there.`);
		if (covered > 0.15) say(`         Something lies over ${Math.round(100 * covered)} % of ${parts[at]}.`);
		if (share < 98) say(`         Only ${share} % of ${parts[at]} is on the picture. ${wide < 0.98 ? 'It is wider than its place: look = { width: 1600 } makes more room on a computer.' : 'It is higher than a picture can be: show a smaller part.'}`);
	}
}

/** A PNG of what the steps gave back, where it was in the window, and how much of the page stands `around` the part. What does not fit is not drawn, so the window grows for a tall part. */
export async function photograph(page, given, { margin = MARGIN, widest = WIDEST, say = console.log } = {}) {
	const parts = [given].flat(), whole = parts.includes(page), found = parts.filter((part) => !whole && typeof part?.boundingBox === 'function');
	const show = async () => {
		await settle(page, { say });
		for (const part of found) await part.scrollIntoViewIfNeeded();
		return whole ? [{ x: 0, y: 0, ...page.viewportSize() }] : boxesOf(parts);
	};
	const look = () => Promise.all(found.map(sightOf)), high = ({ from, to }) => to.y - from.y + 2 * margin;
	let boxes = await show(), sights = await look();
	const { width, height } = page.viewportSize(), tall = high(hull(boxes)), hidden = sights.filter((sight) => sight.high < 0.99 || sight.topped);
	if (!whole && (hidden.length || tall > height)) {
		// A list keeps a line at its top while it scrolls, like the day in a chat: there is room for it above and below.
		const lacks = Math.max(tall - height, ...hidden.map(({ place }) => tall + 80 - place));
		if (lacks > 0) {
			await page.setViewportSize({ width, height: Math.min(Math.ceil(height + lacks) + 100, 2400) });
			await settle(page, { say });
		}
		// Showing the last part may have scrolled the first one away. The highest one goes so far down that all of them stand in the middle.
		if (found.length) {
			const now = await boxesOf(found), place = Math.min(...(await look()).map((sight) => sight.place));
			await found[now.indexOf(now.toSorted((a, b) => a.y - b.y)[0])].evaluate((node, space) => { node.style.scrollMarginTop = `${space}px`; node.scrollIntoView({ block: 'start' }); }, Math.max(margin, (place - high(hull(now))) / 2 + margin));
		}
		boxes = await show();
		sights = await look();
	}
	checkSights(found, sights, say);
	const clip = whole ? boxes[0] : cutOut(boxes, page.viewportSize(), margin, await lookAround(page, boxes), widest);
	const png = await page.screenshot({ clip, caret: 'hide' });
	const colours = await page.evaluate(() => { const theme = getComputedStyle(document.documentElement); return { paper: theme.getPropertyValue('--w-bg'), ink: theme.getPropertyValue('--w-text') }; });
	const { from, to } = hull(boxes), room = (length) => Math.max(0, length); // a part that goes on outside has no room there
	const around = whole ? null : { left: room(from.x - clip.x), right: room(clip.x + clip.width - to.x), above: room(from.y - clip.y), below: room(clip.y + clip.height - to.y) };
	return { png, clip, around, width: clip.width, height: clip.height, ...colours };
}

/** Where the pictures go, in CSS pixels. One stands alone. Two get their names above them, beside each other, or one above the other when they are wide. */
export function arrange(shots) {
	const [{ width, height }] = shots;
	if (shots.length === 1) return { width, height, places: [{ x: 0, y: 0 }] };
	const edge = 16, name = 28, stacked = width > 1.6 * height;
	let x = edge, y = edge + name;
	const places = shots.map((shot) => { const place = { x, y }; if (stacked) y += shot.height + edge + name; else x += shot.width + edge; return place; });
	const most = (side) => Math.max(...shots.map((shot) => shot[side]));
	return { width: stacked ? most('width') + 2 * edge : x, height: stacked ? y - name : y + most('height') + edge, places, name };
}

/** The bytes of the WebP file, its size and the size of what it shows. `shots` come from `photograph`; two of them also have a `name`. The quality only goes down when the file would be too big for a note. */
export async function toWebp(browser, shots, limit = PICTURE_LIMIT) {
	const plan = arrange(shots), scale = Math.min(SHARP, Math.max(1.5, 1600 / plan.width));
	const context = await browser.newContext();
	try {
		const page = await context.newPage();
		const pictures = shots.map(({ png, ...shot }, at) => ({ ...shot, ...plan.places[at], source: `data:image/png;base64,${png.toString('base64')}` }));
		const answer = await page.evaluate(async ({ plan, scale, pictures, limit }) => {
			const canvas = document.createElement('canvas');
			canvas.width = Math.round(plan.width * scale); canvas.height = Math.round(plan.height * scale);
			const paper = canvas.getContext('2d');
			paper.scale(scale, scale);
			paper.imageSmoothingQuality = 'high';
			paper.fillStyle = pictures[0].paper;
			paper.fillRect(0, 0, plan.width, plan.height);
			for (const { source, x, y, width, height, name, ink } of pictures) {
				const image = new Image();
				image.src = source;
				await image.decode();
				paper.drawImage(image, x, y, width, height);
				if (!name) continue;
				paper.fillStyle = paper.strokeStyle = ink;
				paper.font = '600 14px system-ui, sans-serif';
				paper.textBaseline = 'middle';
				paper.fillText(name, x, y - plan.name / 2);
				paper.globalAlpha = 0.25;
				paper.strokeRect(x - 0.5, y - 0.5, width + 1, height + 1);
				paper.globalAlpha = 1;
			}
			for (const quality of [0.94, 0.9, 0.85, 0.8, 0.72, 0.64, 0.55, 0.45]) {
				const file = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
				if (file.type !== 'image/webp') throw new Error('This browser cannot write WebP');
				if (file.size > limit && quality > 0.45) continue;
				const bytes = new Uint8Array(await file.arrayBuffer());
				let text = '';
				for (let at = 0; at < bytes.length; at += 32768) text += String.fromCharCode(...bytes.subarray(at, at + 32768));
				return { width: canvas.width, height: canvas.height, base64: btoa(text) };
			}
		}, { plan, scale, pictures, limit });
		const bytes = Buffer.from(answer.base64, 'base64');
		assert(bytes.length <= limit, `The picture has ${Math.round(bytes.length / 1024)} KB even at a low quality; ${limit / 1024} KB is the most. Show a smaller part.`);
		return { bytes, width: answer.width, height: answer.height, shown: { width: plan.width, height: plan.height } };
	} finally { await context.close(); }
}
