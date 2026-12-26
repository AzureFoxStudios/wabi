// Takes pictures of the real app at every interface size (src/lib/uiSize.ts), on the isolated
// /showcase demo: a browser tab on a computer, a phone, and the desktop app's window. On the way it
// checks what breaks first when a page is zoomed: the page filling the window exactly, menus opening
// at the pointer, and dialogs staying on the screen. Every picture is taken before a finding fails it.
//   node scripts/interface-size-pictures.mjs [folder]
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, devices } from 'playwright';

const origin = 'http://127.0.0.1:5196'; // the only address the showcase runs on
const output = resolve(process.argv[2] || 'test-results/interface-size');
const SIZES = { small: 0.9, normal: 1, big: 1.12, xbig: 1.25, xxbig: 1.5 };
const PLACES = {
	tab: { width: 1536, height: 960, sizes: Object.keys(SIZES) },
	phone: { width: 390, height: 844, sizes: Object.keys(SIZES) },
	// The desktop app zooms its own window. To the page that is a smaller window on a sharper screen.
	app: { width: 1200, height: 800, sizes: ['normal', 'xbig', 'xxbig'] }
};
const SCREENS = { chat: 'morning', settings: 'morning', board: 'project' };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const findings = [], notes = [];

await mkdir(output, { recursive: true });
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'dev', '--host', '127.0.0.1', '--port', '5196', '--strictPort'],
	{ env: { ...process.env, VITE_WABI_SHOWCASE: '1' }, stdio: ['ignore', 'inherit', 'inherit'] });
let browser;

async function open(place, sizeName, scene) {
	const { width, height } = PLACES[place];
	const size = SIZES[sizeName];
	const context = await browser.newContext({
		...(place === 'phone' ? { ...devices['Pixel 7'], viewport: { width, height }, screen: { width, height }, deviceScaleFactor: 2 }
			: place === 'app' ? { viewport: { width: Math.round(width / size), height: Math.round(height / size) }, deviceScaleFactor: size }
			: { viewport: { width, height } }),
		timezoneId: 'Asia/Bangkok', locale: 'en-US', reducedMotion: 'reduce', serviceWorkers: 'block'
	});
	const page = await context.newPage();
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	if (place !== 'app') await page.addInitScript((value) => localStorage.setItem('wabi.uiSize', String(value)), size);
	await page.goto(`${origin}/showcase?scene=${scene}`, { timeout: 120_000 });
	await page.locator('[data-showcase-ready="true"]').waitFor({ state: 'attached', timeout: 120_000 });
	await page.evaluate(() => document.fonts.ready.then(() => {}));
	await page.keyboard.press('Control+Shift+s'); // hides the demo's own button
	await page.waitForTimeout(1200);
	return { context, page, errors };
}

/** The page fills the window and nothing hangs off it. */
const frame = (page) => page.evaluate(() => {
	const app = document.querySelector('.app-container')?.getBoundingClientRect();
	const nav = document.querySelector('.mobile-bottom-nav')?.getBoundingClientRect();
	return {
		window: [innerWidth, innerHeight].map(Math.round),
		bottom: Math.round(nav ? nav.bottom : app?.bottom ?? 0), right: Math.round(app?.right ?? 0),
		wide: document.documentElement.scrollWidth, zoom: document.documentElement.style.getPropertyValue('zoom') || '1',
		text: document.documentElement.style.getPropertyValue('--app-font-scale'),
		share: document.documentElement.style.getPropertyValue('--ui-window'),
		viewport: document.querySelector('meta[name=viewport]')?.content
	};
});
const outside = (page, selector) => page.evaluate((selector) => {
	const box = document.querySelector(selector)?.getBoundingClientRect();
	if (!box) return 'missing';
	return box.left < -1 || box.top < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1
		? `${[box.left, box.top, box.right, box.bottom].map(Math.round)} in ${Math.round(innerWidth)}x${Math.round(innerHeight)}` : '';
}, selector);

async function check(what, run) {
	try {
		const wrong = await run();
		if (wrong) findings.push(`${what}: ${wrong}`);
		else notes.push(`${what}: ok`);
	} catch (error) { findings.push(`${what}: ${error.message.split('\n')[0]}`); }
}

try {
	for (let tries = 0; ; tries++) {
		if (await fetch(`${origin}/showcase`).then((answer) => answer.ok, () => false)) break;
		if (tries > 150) throw new Error('The showcase did not start.');
		await wait(400);
	}
	browser = await chromium.launch({ headless: false, args: ['--disable-gpu'], executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });

	async function picture({ place, sizeName, screen, scene }) {
		const name = `${place}-${screen}-${sizeName}`;
		let opened;
		try {
			const { page, errors } = opened = await open(place, sizeName, scene);
			if (screen === 'settings') {
				await page.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'appearance' } })));
				await page.locator('.wabi-settings-modal').waitFor({ timeout: 15_000 });
				await page.waitForTimeout(700);
				await check(`${name}, Settings stays on the screen`, () => outside(page, '.wabi-settings-modal'));
				await page.locator('#interface-size').scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => findings.push(`${name}: no Interface size row`));
			}
			await page.screenshot({ path: resolve(output, `${name}.png`), animations: 'disabled', caret: 'hide' });
			const seen = await frame(page);
			notes.push(`${name}: ${JSON.stringify(seen)}`);
			if (Math.abs(seen.bottom - seen.window[1]) > 1 || Math.abs(seen.right - seen.window[0]) > 1) findings.push(`${name}: the app ends at ${seen.right}x${seen.bottom}, the window at ${seen.window.join('x')}`);
			if (errors.length) findings.push(`${name}: ${errors[0]}`);

			if (place === 'tab' && screen === 'chat') {
				await check(`${name}, right-click menu opens at the pointer`, async () => {
					const row = page.locator('.channel-sidebar .channel-btn').nth(1);
					// Where the row is drawn, in the window's real pixels: what a hand would aim at.
					const at = await row.evaluate((node) => {
						const zoom = Number(document.documentElement.style.getPropertyValue('zoom')) || 1;
						const box = node.getBoundingClientRect();
						return { x: (box.left + 30) * zoom, y: (box.top + box.height / 2) * zoom };
					});
					await page.mouse.click(at.x, at.y, { button: 'right' });
					await page.locator('.w-menu').first().waitFor({ timeout: 5000 });
					await page.waitForTimeout(300);
					await page.screenshot({ path: resolve(output, `${name}-menu.png`), animations: 'disabled' });
					const away = await page.evaluate(({ x, y }) => {
						const zoom = Number(document.documentElement.style.getPropertyValue('zoom')) || 1;
						const box = document.querySelector('.w-menu').getBoundingClientRect();
						return [box.left * zoom - x, box.top * zoom - y].map(Math.round);
					}, at);
					return away.some((gap) => Math.abs(gap) > 12) ? `${away} px away` : outside(page, '.w-menu');
				});
				await page.keyboard.press('Escape');
				await check(`${name}, dragging the sidebar edge follows the pointer`, async () => {
					const handle = await page.evaluate(() => {
						const zoom = Number(document.documentElement.style.getPropertyValue('zoom')) || 1;
						const box = document.querySelector('.resize-handle-channel')?.getBoundingClientRect();
						return box && { x: (box.left + box.width / 2) * zoom, y: (box.top + box.height / 2) * zoom };
					});
					if (!handle) return ''; // the folded sidebar has no edge to drag
					await page.mouse.move(handle.x, handle.y);
					await page.mouse.down();
					await page.mouse.move(handle.x + 45, handle.y, { steps: 6 });
					await page.mouse.up();
					await page.waitForTimeout(300);
					const after = await page.evaluate(() => {
						const zoom = Number(document.documentElement.style.getPropertyValue('zoom')) || 1;
						const box = document.querySelector('.resize-handle-channel').getBoundingClientRect();
						return (box.left + box.width / 2) * zoom;
					});
					return Math.abs(after - handle.x - 45) > 4 ? `the edge moved ${Math.round(after - handle.x)} px for 45` : '';
				});
			}
		} catch (error) {
			findings.push(`${name}: ${error.message.split('\n')[0]}`);
			await opened?.page.screenshot({ path: resolve(output, `${name}-failed.png`) }).catch(() => {});
		} finally { await opened?.context.close(); }
		console.log(name);
	}

	const all = Object.entries(PLACES).flatMap(([place, { sizes }]) => sizes.flatMap((sizeName) =>
		Object.entries(SCREENS).map(([screen, scene]) => ({ place, sizeName, screen, scene }))));
	// Menus and drags need the pointer and the focus to themselves; the rest runs three at a time.
	const alone = all.filter(({ place, screen }) => place === 'tab' && screen === 'chat');
	const rest = all.filter((one) => !alone.includes(one));
	for (const one of alone) await picture(one);
	await Promise.all([1, 2, 3].map(async () => { for (let one; (one = rest.shift()); ) await picture(one); }));

	// Typed as somebody would type it.
	const { context, page } = await open('tab', 'normal', 'morning');
	await check('/UI size -XBig in the message box', async () => {
		const box = page.locator('textarea.composer__input');
		const said = [];
		page.on('console', (message) => said.push(message.text()));
		await box.click();
		await box.pressSequentially('/UI size -XBig');
		await box.press('Enter');
		await page.waitForTimeout(800);
		await page.screenshot({ path: resolve(output, 'tab-command.png'), animations: 'disabled' });
		const { zoom } = await frame(page);
		return zoom === '1.25' ? '' : `zoom is ${zoom}, the box holds "${await box.inputValue()}", ${said.slice(-3).join(' | ')}`;
	});
	await context.close();
} finally {
	await browser?.close();
	server.kill('SIGTERM');
	await writeFile(resolve(output, 'findings.txt'), [`FINDINGS (${findings.length})`, ...findings, '', 'NOTES', ...notes, ''].join('\n'));
}
console.log(notes.join('\n'));
if (findings.length) { console.error(`\n${findings.length} findings:\n${findings.join('\n')}`); process.exitCode = 1; }
else console.log('PASS: every size fits its window, and menus and drags follow the pointer');
