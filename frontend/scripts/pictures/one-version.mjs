// One picture of one version of the app: starts it with the demo world, goes the steps, photographs.
// take.mjs starts this in the frontend folder of that version and hands over the job as JSON.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { startApp } from '../signed-in-page.mjs';
import { SHARP, WIDEST, photograph, watchLoading } from './camera.mjs';
import { screensOf } from './screens.mjs';
import { EVENING, fillWorld } from './world.mjs';

/** @type {{ steps: string, look: { theme?: string, phone?: boolean, as?: string, width?: number, height?: number, margin?: number, motion?: boolean }, old: boolean, png: string, about: string, stuck: string }} */
const job = JSON.parse(process.argv[2]);
const { look } = job, phone = Boolean(look.phone);
const window = phone ? { width: 390, height: 844 } : { width: look.width ?? 1280, height: look.height ?? 800 };

// The demo world goes into a server of its own, never into one that is there already.
delete process.env.WABI_E2E_URL;
// Letters with grey edges and in their exact places: the picture is shown at other sizes.
const app = await startApp(chromium, { WABI_RATE_LIMIT_RPS: '1000', WABI_RATE_LIMIT_BURST: '2000' }, ['--disable-lcd-text', '--font-render-hinting=none'], process.cwd());
const began = Date.now();
const lap = (what) => console.log(`  ${String(Math.round((Date.now() - began) / 1000)).padStart(3)} s  ${what}`);
let page, failed = false;
try {
	const world = await fillWorld(app);
	lap('Night Crew is in');

	/** The app as this person sees it, on a computer or phone they have used for a while: nothing asks or explains any more. */
	const visit = async (who = 'theo') => {
		const person = world.people[who];
		if (!person) throw new Error(`There is no person "${who}". There are ${Object.keys(world.people).join(', ')}.`);
		if (look.theme) await world.ask('/user/theme', who, { theme_id: look.theme, custom_theme: null, theme_ambient: null });
		const context = await app.device({
			viewport: window, deviceScaleFactor: SHARP, isMobile: phone, hasTouch: phone,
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
	if (!part) throw new Error('The steps gave nothing back. End them with the part that changed, like: return page.locator(\'.composer\'). For the whole window: return page');
	if (phone) await page.mouse.move(-1, -1); // a finger leaves nothing lit
	// Two flat strips stand one above the other, so each may be twice as flat.
	const { png, ...about } = await photograph(page, part, { margin: look.margin, widest: look.before ? 2 * WIDEST : WIDEST });
	writeFileSync(job.png, png);
	writeFileSync(job.about, JSON.stringify(about));
	lap('picture taken');
} catch (error) {
	failed = true;
	console.error(`\n${error.stack ?? error}`);
	if (page) {
		await page.screenshot({ path: `${job.stuck}.png`, scale: 'css' }).catch(() => {});
		writeFileSync(`${job.stuck}.txt`, await page.locator('body').ariaSnapshot().catch(() => ''));
		console.error(`\nThis is where it stopped: ${job.stuck}.png\nWhat is on the page, in words:  ${job.stuck}.txt`);
	}
} finally {
	await app.stop();
}
process.exit(failed ? 1 : 0);
