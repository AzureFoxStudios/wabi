// The app served by Vite against an empty server of its own, with made-up accounts, for the browser
// checks that need people to be signed in the way the sign-in page leaves them (access and refresh
// token, remembered or only for one tab).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const PASSWORD = 'Local-fixture-only-3200!';
const root = fileURLToPath(new URL('../', import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;

/** Panels get windows with a page of their own on this device, as where the main page can't draw in another window. */
export const windowsOfTheirOwnPage = (context) => context.addInitScript(() => {
	const open = window.open;
	window.open = (address, ...rest) => (address === 'about:blank' ? null : open.call(window, address, ...rest));
});

/** Requests to one server, as any client makes them. */
export function apiOf(origin) {
	const api = async (path, { token, method = 'POST', body, headers } = {}) => {
		const response = await fetch(`${origin}/api${path}`, {
			method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
			body: body === undefined ? undefined : JSON.stringify(body)
		});
		return { status: response.status, body: await response.json().catch(() => null) };
	};
	const account = (answer) => ({ id: answer.user.id, name: answer.user.username, token: answer.accessToken, refresh: answer.refreshToken, origin });
	return Object.assign(api, {
		/** `more`: what else a new account may carry, like its `handle`. */
		register: async (username, more = {}) => {
			const { status, body } = await api('/auth/register', { body: { username, password: PASSWORD, ...more } });
			assert.equal(status, 200, `register ${username}`);
			return account(body);
		},
		signIn: async (username, password = PASSWORD) => {
			const { status, body } = await api('/auth/login', { body: { username, password } });
			assert.equal(status, 200, `sign in ${username}`);
			return { ...account(body), answer: body };
		},
		stepup: async (token) => (await api('/auth/stepup', { token, body: { password: PASSWORD } })).body.stepupToken,
		/** Asking for the profile changes nothing, unlike a refresh. */
		signedIn: async (person) => (await api('/user/me', { token: person.token, method: 'GET' })).status === 200,
		/** Spends the refresh token: only for a last look. */
		canRenew: async (person) => (await api('/auth/refresh', { body: { refreshToken: person.refresh } })).status === 200
	});
}

/**
 * `chromium` comes from the check itself: run-browser-checks.mjs finds the checks by that import. `env`: for the server; `args`: for the browser.
 * `app`: the frontend folder to serve. Another one than this only in a process that runs in it, because SvelteKit takes the working folder.
 */
export async function startApp(chromium, env = {}, args = [], app = root) {
	const server = await emptyServer({ env });
	const api = apiOf(server.origin);
	process.env.VITE_SOCKET_URL = server.origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	const vite = await createServer({ root: app, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const address = `http://127.0.0.1:${vite.httpServer.address().port}`;
	const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args });

	return {
		server, api, browser, address, password: PASSWORD,
		device: (options = {}) => browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, ...options }),
		/** A tab with this person signed in. `remember` also writes what "stay signed in" keeps for other tabs; `at` is another address of the app. */
		async tab(context, person, { remember = false, guest = false, shell = true, at = address } = {}) {
			const page = await context.newPage();
			page.setDefaultTimeout(15_000);
			page.setDefaultNavigationTimeout(90_000);
			await page.addInitScript(({ person, remember, guest }) => {
				if (sessionStorage.getItem('fixture-seeded')) return; // a reload keeps what the app left
				sessionStorage.setItem('fixture-seeded', '1');
				const scope = encodeURIComponent(person.origin);
				sessionStorage.setItem(`wabi_auth_token:${scope}`, person.token);
				sessionStorage.setItem(`wabi_refresh_token:${scope}`, person.refresh);
				if (guest) sessionStorage.setItem(`wabi_guest_stays_until:${scope}`, String(Date.now() + 600_000));
				if (guest) sessionStorage.setItem(`wabi_temp_guest:${scope}`, '1');
				if (remember) {
					localStorage.setItem(`wabi_persisted_auth_token:${scope}`, person.token);
					localStorage.setItem(`wabi_persisted_refresh_token:${scope}`, person.refresh);
				}
				localStorage.setItem(`wabi_username:${scope}`, person.name);
				localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.id));
				localStorage.setItem('wabi_has_logged_in', 'true');
			}, { person, remember, guest });
			await page.goto(at, { waitUntil: 'load' });
			if (shell) await waitForAppShell(page, { timeout: 90_000 });
			return page;
		},
		/** On a busy machine a language can fail to arrive; asking again gets it. */
		setLanguage: async (page, code) => {
			const ask = () => page.evaluate(async (code) => { await (await import('/src/lib/i18n/index.ts')).setAppLocale(code); return document.documentElement.lang; }, code);
			for (let left = 2; ; left--) {
				try { if (await ask() === code || !left) return; } catch (error) { if (!left) throw error; }
			}
		},
		/**
		 * Another window size, with the page's answer to it. The app swaps its desktop and phone layout itself, a frame
		 * after the window changed; whoever measures before that finds the stage 0 wide between two side panels.
		 */
		resize: async (page, viewport) => {
			await page.setViewportSize(viewport);
			await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
		},
		languages: (page) => page.evaluate(async () => (await import('/src/lib/i18n/index.ts')).getAvailableLocales().map(({ code }) => code)),
		picture: async (target, name) => { if (pictures) await target.screenshot({ path: join(pictures, `${name}.png`) }); },
		/** What was on screen when a check failed. */
		failed: async () => {
			if (!pictures) return;
			const pages = browser.contexts().flatMap((context) => context.pages());
			await Promise.all(pages.map((page, index) => page.screenshot({ path: join(pictures, `failed-${index}.png`) }).catch(() => undefined)));
		},
		stop: async () => { await browser.close(); await vite.close(); await server.stop(); }
	};
}
