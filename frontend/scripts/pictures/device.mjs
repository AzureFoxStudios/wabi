// What every picture is taken with: the real app on a server of its own, and a computer or phone that somebody
// has used for a while. The picture command, the tour and their checks share it.
import { startApp } from '../signed-in-page.mjs';
import { watchLoading } from './camera.mjs';
import { EVENING } from './world.mjs';

/** SvelteKit's remarks about the set-up of the app look like errors and are none. */
const REMARKS = /by SvelteKit:|SvelteKit's auto-generated|^\s*- root$|\/api\/public\/launch-page/;

/** The app, ready for the demo world. `folder`: as in `startApp`. */
export function startEmpty(chromium, folder) {
	for (const kind of ['log', 'warn', 'error']) {
		const say = console[kind];
		console[kind] = (...words) => { if (!REMARKS.test(words.join(' ').replace(/\u001b\[\d+m/g, ''))) say(...words); };
	}
	// The demo world goes into a server of its own, never into one that is there already.
	delete process.env.WABI_E2E_URL;
	// Letters with grey edges and in their exact places, because a picture is shown at other sizes. And a microphone, for the voice rooms.
	return startApp(chromium, { WABI_RATE_LIMIT_RPS: '1000', WABI_RATE_LIMIT_BURST: '2000' }, ['--disable-lcd-text', '--font-render-hinting=none', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'], folder);
}

/** A computer or a phone on which nothing asks or explains any more. `size`: its window, as Playwright takes it. */
export async function usedDevice(app, size, { motion = false } = {}) {
	const context = await app.device({ ...size, permissions: ['microphone', 'camera'], reducedMotion: motion ? 'no-preference' : 'reduce', locale: 'en-GB', timezoneId: EVENING });
	watchLoading(context);
	await context.addInitScript((motion) => {
		localStorage.setItem('wabi_locale', 'en');
		localStorage.setItem('notificationsEnabled', 'false');
		localStorage.setItem('wabi_perf_note_seen', '1');
		localStorage.setItem('wabi.pwa.installBannerDismissedAt', String(Date.now()));
		if (!motion) localStorage.setItem('accessibilitySettings', JSON.stringify({ reducedMotion: true }));
	}, motion);
	return context;
}
