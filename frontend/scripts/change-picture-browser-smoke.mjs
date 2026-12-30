// The picture command of the change notes (changes/README.md), from the command line to the file: the calendar
// of 30 December in this folder, beside an older version made for this check, on a phone and in a theme of its
// own. The older one has a red frame around the calendar: it has to be on "Before" and nowhere else, and the
// rest has to look the same. Then, in one app: the ways to the screens in a narrow window, wrong names, a
// voice room, and parts that would be missing on a picture.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PICTURE_LIMIT } from '../../scripts/changes.mjs';
import { pageOf, photograph, watchLoading } from './pictures/camera.mjs';
import { screensOf } from './pictures/screens.mjs';
import { fillWorld } from './pictures/world.mjs';
import { startApp } from './signed-in-page.mjs';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));

/** This folder as it is now, changes without a commit too, with one more line of CSS. Git keeps it for a while, on no branch. */
function olderVersion() {
	const room = mkdtempSync(join(tmpdir(), 'wabi-older-')), who = { NAME: 'Check', EMAIL: 'check@example.com', DATE: '2026-12-30T12:00:00Z' };
	const env = { ...process.env, GIT_INDEX_FILE: join(room, 'index'), ...Object.fromEntries(['AUTHOR', 'COMMITTER'].flatMap((as) => Object.entries(who).map(([key, value]) => [`GIT_${as}_${key}`, value]))) };
	const git = (args, input) => execFileSync('git', args, { cwd: at('../../'), env, input, encoding: 'utf8', maxBuffer: 1e8 }).trim(), css = 'frontend/src/styles/shell.css';
	try {
		git(['read-tree', 'HEAD']);
		git(['add', '--all', '--', 'frontend', 'shared', 'packages', 'changes']);
		const blob = git(['hash-object', '-w', '--stdin'], `${readFileSync(at(`../../${css}`), 'utf8')}\n.pcal { outline: 12px solid #f00 !important; outline-offset: -12px !important; }\n`);
		git(['update-index', '--cacheinfo', `100644,${blob},${css}`]);
		return git(['commit-tree', git(['write-tree']), '-m', 'An older version for change-picture-browser-smoke.mjs']);
	} finally { rmSync(room, { recursive: true, force: true }); }
}

const file = at('../test-results/pictures/project-calendar-aero-phone-before.webp');
rmSync(file, { force: true });
execFileSync(process.execPath, [at('../../scripts/changes.mjs'), 'picture', '--phone', '--theme', 'aero', '2026-12-30/project-calendar', '--before', olderVersion()], { stdio: 'inherit' });

const bytes = readFileSync(file);
assert(bytes.length <= PICTURE_LIMIT, `${bytes.length} bytes`);
for (const window of ['window', 'window-before']) assert.match(readFileSync(at(`../test-results/pictures/project-calendar-${window}.txt`), 'utf8'), /button "Calendar"/, 'the words of the whole window');
const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
try {
	const page = await browser.newPage();
	const seen = await page.evaluate(async (source) => {
		const image = new Image();
		image.src = source;
		await image.decode();
		// Two phones beside each other, with 16 points of paper left, right and between them, and their names above (`arrange` in camera.mjs).
		const scale = Math.min(3, 1600 / (2 * 390 + 48)), wide = image.width / scale / 2 - 24, top = 44, high = image.height / scale - top - 16;
		/** A piece of the picture at half its size on the screen: whether a letter starts half a point further left does not count. */
		const piece = (x, y, width, height) => {
			const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(width / 2), height: Math.round(height / 2) }), paper = canvas.getContext('2d');
			paper.imageSmoothingQuality = 'high';
			paper.drawImage(image, x * scale, y * scale, width * scale, height * scale, 0, 0, canvas.width, canvas.height);
			return paper.getImageData(0, 0, canvas.width, canvas.height).data;
		};
		const red = (x) => { const strip = piece(x + 3, top + 20, 6, high - 40); let count = 0; for (let point = 0; point < strip.length; point += 4) if (strip[point] > 200 && strip[point + 1] < 60 && strip[point + 2] < 60) count++; return (400 * count) / strip.length; };
		const inside = (x) => piece(x + 15, top + 15, wide - 30, high - 30), before = inside(16), after = inside(32 + wide), colours = new Set();
		let apart = 0;
		for (let point = 0; point < before.length; point += 4) {
			if (Math.abs(before[point] - after[point]) + Math.abs(before[point + 1] - after[point + 1]) + Math.abs(before[point + 2] - after[point + 2]) > 90) apart++;
			colours.add(`${before[point] >> 3} ${before[point + 1] >> 3} ${before[point + 2] >> 3}`);
		}
		return { width: image.width, height: image.height, colours: colours.size, apart: (400 * apart) / before.length, red: { before: red(16), after: red(32 + wide) } };
	}, `data:image/webp;base64,${bytes.toString('base64')}`);
	console.log(seen);
	assert(seen.width >= 1200 && seen.height >= 600, 'the picture is not sharp');
	assert(seen.colours > 40, 'there is next to nothing on the picture');
	assert(seen.red.before > 90 && seen.red.after < 1, `"Before" is not the older version, or "After" is: ${JSON.stringify(seen.red)}`);
	assert(seen.apart < 1, `${seen.apart.toFixed(1)} % of the points differ between two pictures of the same app`);
} finally { await browser.close(); }

// Between a phone and a computer the list of rooms is folded away, and the button for Settings with it.
const app = await startApp(chromium, { WABI_RATE_LIMIT_RPS: '1000', WABI_RATE_LIMIT_BURST: '2000' }, ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']);
try {
	const world = await fillWorld(app);
	const visit = async (who, width) => {
		const context = await app.device({ viewport: { width, height: 800 }, reducedMotion: 'reduce', locale: 'en-GB', permissions: ['microphone', 'camera'] });
		watchLoading(context);
		const tab = await app.tab(context, world.people[who]);
		tab.setDefaultTimeout(30_000); // as in one-version.mjs
		return tab;
	};
	const page = await visit('mira', 900), open = screensOf(page, world);
	const shows = async (selector, words) => assert.match(await page.locator(selector).first().innerText(), words);
	await open.room('game-night');
	await shows('.stage-bar', /game-night/);
	await open.settings('Appearance', 'Reading');
	await shows('.settings-parts__tab[aria-selected="true"]', /Reading/);
	await open.admin('Roles');
	await shows('.admin-heading', /Roles/);
	for (const name of ['Decisions', 'Calendar', 'Discussion']) {
		await open.project(name);
		await shows('.project-tabs [aria-current="page"]', new RegExp(name));
	}
	assert.equal(await page.locator('.compact-sidebar-toggle').getAttribute('aria-expanded'), 'false', 'the list of rooms lies over the page');
	await open.profile('leo'); // who is offline, and those are folded away
	await shows('.popout-container .pp', /Leo Martin/);
	for (const [way, name, right] of [['room', 'game night', 'game-night'], ['project', 'Timeline', 'Calendar'], ['workspace', 'Planner', 'My Planner'], ['settings', 'Look', 'Appearance'], ['admin', 'Role', 'Roles'], ['profile', 'Sofia', 'sofia']]) {
		const began = Date.now();
		await assert.rejects(open[way](name), new RegExp(`There is no .*"${name}"\\. There are .*${right}`));
		assert(Date.now() - began < 10_000, `a wrong name for ${way} was waited for`);
	}

	// Two parts are both on the picture: also when showing the second one scrolls the first one away, and when the window has to grow for them.
	const wide = await visit('theo', 1280), go = screensOf(wide, world), line = (text) => wide.locator('[data-message-id]').filter({ hasText: text }).first();
	await go.room('general');
	for (const parts of [[line("we don't know that"), line('who is in tonight')], [line('server is back'), line('then you sit in the Loud Room')]]) {
		const said = [], { clip } = await photograph(wide, parts, { say: (words) => said.push(words) });
		for (const part of parts) {
			const { y, height } = await part.boundingBox();
			assert(y >= clip.y && y + height <= clip.y + clip.height, `${part} is not on the picture`);
		}
		assert.deepEqual(said, []);
	}
	// The line with the day lies over the top of the list. A message under it comes out whole.
	// The window is low, so that the message gets up there also while the picture below it is not drawn.
	await wide.setViewportSize({ width: 1280, height: 600 });
	const under = line("we don't know that");
	const places = () => under.evaluate((node) => {
		const lower = node.getBoundingClientRect(), upper = document.querySelector('.stream-float .stream-day')?.getBoundingClientRect(), list = node.closest('.messages');
		return { covered: Boolean(upper) && upper.bottom > lower.top + 1 && upper.top < lower.bottom, message: [lower.top, lower.bottom], day: upper && [upper.top, upper.bottom], scrolled: list.scrollTop, below: list.scrollHeight - list.scrollTop - list.clientHeight };
	});
	let now;
	const end = Date.now() + 20_000;
	do {
		await under.evaluate((node) => { node.style.scrollMarginTop = '4px'; node.scrollIntoView({ block: 'start' }); });
		await wide.waitForTimeout(200);
		now = await places();
	} while (!now.covered && Date.now() < end);
	assert(now.covered, `the check has lost its case: nothing lies over the message ${JSON.stringify(now)}`);
	await photograph(wide, under);
	now = await places();
	assert.equal(now.covered, false, `the day lies over the message ${JSON.stringify(now)}`);
	await wide.setViewportSize({ width: 1280, height: 800 });
	await go.settings('Appearance');
	await assert.rejects(photograph(wide, wide.locator('.composer')), /Something lies over/);
	await wide.keyboard.press('Escape');
	await go.room('general');
	// What nobody sees is no picture.
	await assert.rejects(photograph(wide, wide.locator('.message-actions').first()), /Nobody sees .*hover/);
	assert.equal(pageOf(page.locator('.composer'), wide), page, 'a part on somebody else\'s page');
	assert.throws(() => pageOf([page.locator('body'), wide.locator('body')], wide), /different people/);

	// The first click in a voice room only joins. Coming back opens what is there.
	for (const [name, words] of [['Loud Room', /Amara Okafor/], ['Loud Room', /Theo Park/]]) {
		await go.room(name);
		assert.match(await wide.locator('.cstage').innerText(), words);
	}
	await go.room('art');
	assert.match(await wide.locator('.stage-bar').first().innerText(), /art/);
	assert.equal(await wide.locator('.cstage').count(), 0);
} finally { await app.stop(); }
console.log('PASS the picture of a change');
process.exit(0);
