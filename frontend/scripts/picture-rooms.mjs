// Shared by the browser checks of rooms full of pictures (gallery-tidy, album-switch): the built app on an
// empty server of its own, made-up people with a browser each, and painted pictures to put up.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const PASSWORD = 'Disposable-Pictures-2026!';

/** `chromium` comes from the check itself: run-browser-checks.mjs finds the checks by that import. `name` starts the names of its screenshots, and `args` are for the browser.
 * With `shaders` everything may take its time: without a graphics card, beside other work, one picture can need seconds. */
export async function pictureRooms(chromium, name, args = [], { shaders = false } = {}) {
	const { origin, stop } = await emptyServer();
	const browser = await chromium.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH, args });
	const errors = [], refused = [];
	const folder = process.env.WABI_SMOKE_SCREENSHOTS;
	if (folder) await mkdir(folder, { recursive: true });
	let shots = 0;

	async function call(path, method = 'GET', body, person, more = {}) {
		const response = await fetch(`${origin}/api${path}`, {
			method, headers: { 'Content-Type': 'application/json', ...(person ? { Authorization: `Bearer ${person.accessToken}` } : {}), ...more },
			body: body ? JSON.stringify(body) : undefined
		});
		const text = await response.text();
		assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
		return text ? JSON.parse(text) : null;
	}
	async function upload(room, person, bytes, fileName = 'made-up.png') {
		const { uploadId, uploadToken } = await call('/upload/resumable/init', 'POST', { fileName, fileSize: bytes.length, mimeType: 'image/png', channelId: room }, person);
		const chunk = await fetch(`${origin}/api/upload/resumable/chunk?uploadId=${uploadId}&offset=0`, {
			method: 'PUT', headers: { Authorization: `Bearer ${person.accessToken}`, 'x-upload-token': uploadToken }, body: bytes
		});
		assert.ok(chunk.ok, `sending ${fileName}: ${chunk.status}`);
		return (await call('/upload/resumable/complete', 'POST', { uploadId, uploadToken }, person)).fileUrl;
	}

	return {
		origin, browser, errors, call, upload, password: PASSWORD,
		register: (username) => call('/auth/register', 'POST', { username, password: PASSWORD }),
		async room(roomName, channel_type, owner, ...others) {
			const made = await call('/channels', 'POST', { name: roomName, channel_type }, owner);
			const id = made.id ?? made.channel.id;
			for (const person of others) await call(`/channels/${id}/join`, 'POST', undefined, person);
			return id;
		},
		/** Pictures with something to see in them: a sky, hills and a sun in other colours each time. */
		async paint(count) {
			const page = await browser.newPage();
			const data = await page.evaluate((count) => Array.from({ length: count }, (_, n) => {
				const canvas = Object.assign(document.createElement('canvas'), { width: n % 3 === 1 ? 480 : 960, height: 640 });
				const pen = canvas.getContext('2d'), sky = pen.createLinearGradient(0, 0, 0, 640), hue = (n * 67 + 210) % 360;
				sky.addColorStop(0, `hsl(${hue} 60% 30%)`); sky.addColorStop(1, `hsl(${hue + 60} 75% 72%)`);
				pen.fillStyle = sky; pen.fillRect(0, 0, 960, 640);
				pen.fillStyle = '#fff3c4'; pen.beginPath(); pen.arc(180 + n * 60, 170, 56, 0, 7); pen.fill();
				for (const layer of [0, 1, 2]) {
					pen.fillStyle = `hsl(${hue + 120} 35% ${34 - layer * 10}%)`; pen.beginPath(); pen.moveTo(0, 640);
					for (let x = 0; x <= 960; x += 8) pen.lineTo(x, 380 + layer * 70 + Math.sin(x / (90 - layer * 20) + n + layer) * 46);
					pen.lineTo(960, 640); pen.fill();
				}
				return canvas.toDataURL('image/png').split(',')[1];
			}), count);
			await page.close();
			return data.map((one) => Buffer.from(one, 'base64'));
		},
		/** A browser of its own for one person; every page of it is signed in. Without a person, nobody is. */
		async device(person, more = {}) {
			const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'], ...more });
			context.setDefaultTimeout(shaders ? 60_000 : 20_000);
			if (shaders) await context.addInitScript(() => { globalThis.__wabiShaderPatience = 30; });
			context.on('page', (page) => {
				page.on('pageerror', (error) => errors.push(error.stack ?? error.message));
				page.on('response', (answer) => { if (answer.status() >= 400) refused.push(`${answer.status()} ${answer.request().method()} ${new URL(answer.url()).pathname}`); });
				page.on('requestfailed', (request) => refused.push(`${request.failure()?.errorText} ${request.method()} ${new URL(request.url()).pathname}`));
				// Somebody has to listen all the time, or the first file window after a pause opens for real and nobody hears of it.
				page.on('filechooser', () => {});
			});
			await context.addInitScript(({ origin, person }) => {
				// A picture in a tab of its own is locked in by the server: it has no storage, and says "null" here.
				if (self.origin !== origin) return;
				localStorage.setItem('notificationsEnabled', 'false');
				if (!person) return;
				const scope = encodeURIComponent(origin);
				sessionStorage.setItem(`wabi_auth_token:${scope}`, person.accessToken);
				localStorage.setItem(`wabi_username:${scope}`, person.user.username);
				localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.user.id));
				if (!person.guest) return;
				sessionStorage.setItem(`wabi_temp_guest:${scope}`, '1');
				sessionStorage.setItem(`wabi_guest_stays_until:${scope}`, String(Date.now() + 3_600_000));
			}, { origin, person });
			return context;
		},
		/** Whether `look` gives another picture than `before`, sooner or later. */
		async changes(before, look) {
			for (let tries = 0; tries < 60; tries++) {
				if (!before.equals(await look())) return true;
				await new Promise((done) => setTimeout(done, 500));
			}
			return false;
		},
		/** The same on a phone, in one of the languages. */
		async phone(person, language) {
			const context = await this.device(person, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
			await context.addInitScript(({ origin, language }) => { if (location.origin === origin) localStorage.setItem('wabi_locale', language); }, { origin, language });
			return context;
		},
		async open(context, address = origin) {
			const page = await context.newPage();
			await page.goto(address);
			await waitForAppShell(page);
			return page;
		},
		async openRoom(page, roomName) {
			const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
			if (await channels.isVisible()) await channels.click();
			await page.getByRole('button', { name: new RegExp(`\\b${roomName}\\b`) }).first().click();
		},
		async picture(page, what) {
			if (!folder) return;
			await page.waitForTimeout(400); // whatever fades in is there by then
			await page.screenshot({ path: `${folder}/${name}-${String(++shots).padStart(2, '0')}-${what}.png` });
		},
		/** What can be pressed in there and is less than a finger wide or high. A hair under 44 counts as 44: while a dialog slides in, the browser gives 43.99999 for it. */
		tooSmall: (page, inside, except = '[role="switch"]') => page.evaluate(({ inside, except }) => [...document.querySelectorAll(`${inside} :is(button, label:not([for]), a, textarea)`)].flatMap((node) => {
			const { width, height } = node.getBoundingClientRect();
			return !node.matches(except) && width > 0 && (width < 43.9 || height < 43.9) ? [`${node.className} ${node.ariaLabel ?? node.textContent.trim()}: ${Math.round(width)} × ${Math.round(height)}`] : [];
		}), { inside, except }),
		async step(what, run) {
			try {
				await run();
			} catch (error) {
				console.log(`The last requests that did not get through:\n  ${refused.slice(-12).join('\n  ') || 'none'}`);
				// What every page showed when it went wrong.
				let n = 0;
				if (folder) for (const page of browser.contexts().flatMap((context) => context.pages())) await page.screenshot({ path: `${folder}/${name}-failed-${n++}.png`, timeout: 5000 }).catch(() => {});
				throw error;
			}
			console.log(`ok  ${what}`);
		},
		async stop() { await browser.close(); await stop(); }
	};
}
