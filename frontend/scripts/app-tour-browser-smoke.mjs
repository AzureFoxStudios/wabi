// The tour (`node scripts/changes.mjs tour`, changes/README.md) from the command line to its page: three
// screens of three people, on a computer and on a phone, and what one does with that page to find a bad button.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const at = (path) => fileURLToPath(new URL(path, import.meta.url)), page = at('../test-results/tour-part.html');
const stops = ['Before signing in: Sign in', 'Chat: Jump to', 'Server Center: Roles'];
rmSync(page, { force: true });
execFileSync(process.execPath, [at('../../scripts/changes.mjs'), 'tour', ...stops], { stdio: 'inherit' });
assert.deepEqual(readdirSync(at('../test-results/tour-part')).filter((name) => !name.includes('-whole')), [
	'001-before-signing-in-sign-in-computer.webp', '001-before-signing-in-sign-in-phone.webp',
	'002-chat-jump-to-computer.webp', '002-chat-jump-to-phone.webp',
	'003-server-center-roles-computer.webp', '003-server-center-roles-phone.webp'
]);

// A wrong name of a theme is said at once, before a walk of 15 minutes in the wrong colours.
assert.throws(() => execFileSync(process.execPath, [at('../../scripts/changes.mjs'), 'tour', ...stops, '--theme', 'areo'], { encoding: 'utf8', stdio: 'pipe' }), ({ stderr }) => /There is no theme "areo"\. There are .*aero/s.test(stderr));

const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
try {
	const context = await browser.newContext({ viewport: { width: 1800, height: 1300 }, permissions: ['clipboard-read', 'clipboard-write'] });
	const tour = await context.newPage(), faults = [];
	tour.on('pageerror', (error) => faults.push(error.message));
	await tour.goto(pathToFileURL(page).href);
	assert.deepEqual(await tour.locator('nav a').allTextContents(), ['1 Sign in', '2 Jump to', '3 Roles']);
	const sizes = await tour.locator('.pair > figure:not(details figure) > img').evaluateAll((all) => Promise.all(all.map(async (image) => { await image.decode(); return [image.naturalWidth, image.width]; })));
	assert.deepEqual(sizes, [[1280, 1280], [780, 390], [1280, 1280], [780, 390], [1280, 1280], [780, 390]], 'sharp, and as large as in the app');

	// Point at a button, press it, say what is wrong with it.
	await tour.locator('#find').fill('sign in');
	assert.equal(await tour.locator('section:visible').count(), 1);
	const picture = tour.locator('section:visible img').first();
	await picture.scrollIntoViewIfNeeded();
	const { x, y } = await picture.boundingBox();
	const [left, top, width, height, name] = await tour.evaluate(() => stops[0].computer.controls.find(([, , , , name]) => name === 'Create a registered account'));
	assert.deepEqual(await tour.evaluate(() => stops.flatMap(({ computer, phone }) => [...computer.controls, ...phone.controls]).filter(([, , , , name]) => ['input', 'select', 'textarea'].includes(name))), [], 'every field has a name');
	assert.equal(await tour.locator('#blocked').isVisible(), false);
	await tour.mouse.move(x + left + width / 2, y + top + height / 2);
	assert.equal(await tour.locator('section:visible figure i').first().innerText(), `${name} ${width} × ${height}`);
	await tour.mouse.down(); await tour.mouse.up();
	await tour.keyboard.type('It looks like a link.');
	await tour.locator('#copy').click();
	assert.match(await tour.evaluate(() => navigator.clipboard.readText()), new RegExp(`- 1 Before signing in: Sign in, computer: "${name}" \\(${width} × ${height} at ${left}, ${top}\\): It looks like a link\\.$`));
	await tour.reload();
	assert.equal(await tour.locator('li input').inputValue(), 'It looks like a link.', 'the list is still there tomorrow');
	assert.deepEqual(faults, []);
} finally { await browser.close(); }
console.log('PASS the tour of the app');
