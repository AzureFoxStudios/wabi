// One picture of one version of the app: starts it with the demo world, goes the steps, photographs.
// take.mjs starts this in the frontend folder of that version and hands over the job as JSON.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { startApp } from '../signed-in-page.mjs';
import { MARGIN, SHARP, WIDEST, pageOf, photograph, watchLoading } from './camera.mjs';
import { screensOf } from './screens.mjs';
import { EVENING, fillWorld } from './world.mjs';

/** @type {{ steps: string, look: { theme?: string, phone?: boolean, as?: string, width?: number, height?: number, margin?: number, motion?: boolean }, old: boolean, png: string, about: string, window: string }} */
const job = JSON.parse(process.argv[2]);
const { look } = job, phone = Boolean(look.phone);
const window = phone ? { width: 390, height: 844 } : { width: look.width ?? 1280, height: look.height ?? 800 };

/** SvelteKit's remarks about the set-up of the app look like errors and are none. */
const REMARKS = /by SvelteKit:|SvelteKit's auto-generated|^\s*- root$|\/api\/public\/launch-page/;
for (const kind of ['log', 'warn', 'error']) {
	const say = console[kind];
	console[kind] = (...words) => { if (!REMARKS.test(words.join(' ').replace(/\u001b\[\d+m/g, ''))) say(...words); };
}

// The demo world goes into a server of its own, never into one that is there already.
delete process.env.WABI_E2E_URL;
// Letters with grey edges and in their exact places: the picture is shown at other sizes. And a microphone, for the voice rooms.
const app = await startApp(chromium, { WABI_RATE_LIMIT_RPS: '1000', WABI_RATE_LIMIT_BURST: '2000' }, ['--disable-lcd-text', '--font-render-hinting=none', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'], process.cwd());
const began = Date.now();
const lap = (what) => console.log(`  ${String(Math.round((Date.now() - began) / 1000)).padStart(3)} s  ${what}`);
let page, failed = false;
/** Everybody whose page is open, by their short name. */
const pages = new Map();
/** The whole window as it was at the end, with a frame around what was cut out, and all words and buttons on it. */
const keepWindow = async (tab, path, cut) => {
	if (cut) await tab.evaluate(({ x, y, width, height }) => {
		const frame = Object.assign(document.createElement('div'), { popover: 'manual' }); // stands above everything, a dialog too
		frame.style.cssText = `inset: ${y}px auto auto ${x}px; box-sizing: border-box; width: ${width}px; height: ${height}px; margin: 0; padding: 0; border: 3px solid #f0f; background: none; pointer-events: none`;
		document.body.append(frame);
		frame.showPopover();
	}, cut);
	await tab.screenshot({ path: `${path}.jpg`, type: 'jpeg', quality: 80, scale: 'css' });
	writeFileSync(`${path}.txt`, await tab.locator('body').ariaSnapshot());
};
try {
	const world = await fillWorld(app);
	lap('Night Crew is in');

	/** The app as this person sees it, on a computer or phone they have used for a while: nothing asks or explains any more. */
	const visit = async (who = 'theo') => {
		const person = world.people[who];
		if (!person) throw new Error(`There is no person "${who}". There are ${Object.keys(world.people).join(', ')}.`);
		if (look.theme) await world.ask('/user/theme', who, { theme_id: look.theme, custom_theme: null, theme_ambient: null });
		const context = await app.device({
			viewport: window, deviceScaleFactor: SHARP, isMobile: phone, hasTouch: phone, permissions: ['microphone', 'camera'],
			reducedMotion: look.motion ? 'no-preference' : 'reduce', locale: 'en-GB', timezoneId: EVENING
		});
		watchLoading(context);
		await context.addInitScript((still) => {
			localStorage.setItem('wabi_locale', 'en');
			localStorage.setItem('notificationsEnabled', 'false');
			localStorage.setItem('wabi_perf_note_seen', '1');
			localStorage.setItem('wabi.pwa.installBannerDismissedAt', String(Date.now()));
			if (still) localStorage.setItem('accessibilitySettings', JSON.stringify({ reducedMotion: true }));
		}, !look.motion);
		const tab = await app.tab(context, person);
		tab.setDefaultTimeout(30_000);
		page ??= tab;
		pages.set(who, tab);
		if (look.theme) {
			const known = await tab.evaluate(async () => Object.keys((await import('/src/lib/theme/themes.ts')).THEMES));
			if (!known.includes(look.theme)) throw new Error(`There is no theme "${look.theme}". There are ${known.join(', ')}.`);
			await tab.waitForFunction((theme) => document.documentElement.dataset.theme === theme, look.theme);
		}
		return { page: tab, open: screensOf(tab, world) };
	};
	const first = await visit(look.as);
	lap(`${world.people[look.as ?? 'theo'].name} is signed in`);
	const { default: steps } = await import(pathToFileURL(job.steps).href);
	const part = await steps({ ...first, world, visit, old: job.old, phone });
	if (!part) throw new Error('The steps gave nothing back. End them with the part that changed, like: return page.locator(\'.composer\')');
	page = pageOf(part, page); // it may be somebody else's by now
	if (phone) await page.mouse.move(-1, -1); // a finger leaves nothing lit
	// Two flat strips stand one above the other, so each may be twice as flat.
	const { margin = MARGIN } = look, { png, clip, around, ...about } = await photograph(page, part, { margin, widest: look.before ? 2 * WIDEST : WIDEST });
	writeFileSync(job.png, png);
	writeFileSync(job.about, JSON.stringify(about));
	lap(around ? `picture taken. Around the part: ${Object.entries(around).map(([side, size]) => `${Math.round(size)} ${side}`).join(', ')}` : 'picture of the whole window taken');
	if (around && Object.values(around).some((size) => Math.abs(size - margin) > 2)) console.log(`         Not ${margin} everywhere: a small or flat part gets more of the page, and an edge moves when it would cut through words.\n         Something in it that does not belong? Give back a taller or a narrower part.`);
	await keepWindow(page, job.window, clip).catch((error) => console.error(`The whole window could not be kept: ${error.message}`));
} catch (error) {
	failed = true;
	console.error(`\n${error.stack ?? error}`);
	for (const [who, tab] of pages) {
		const path = pages.size > 1 ? `${job.window}-${who}` : job.window;
		await keepWindow(tab, path).then(() => console.error(`\nThis is where it stopped${pages.size > 1 ? ` for ${who}` : ''}: ${path}.jpg\nAll words and buttons there: ${path}.txt`), () => {});
	}
} finally {
	await app.stop();
}
process.exit(failed ? 1 : 0);
