// The tour: every main screen of the app, on a computer and on a phone, on one page.
// `node scripts/changes.mjs tour` starts this. The walk itself is in walk.mjs, the page in tour-page.html.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { settle } from './camera.mjs';
import { alone, frontend, lendPackages } from './ready.mjs';
import { git, remarkOn, serverProgram } from './server-program.mjs';

const HELP = `Every main screen of Wabi on one page, on a computer and on a phone (changes/README.md):

  node scripts/changes.mjs tour                          all of them, which takes about 15 minutes
  node scripts/changes.mjs tour settings "a card"        only those with one of these in their name
  node scripts/changes.mjs tour --theme aero             in this theme`;
const SIZES = {
	computer: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
	phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }
};

const wanted = process.argv.slice(2), at = wanted.indexOf('--theme');
const theme = at >= 0 ? wanted.splice(at, 2)[1] ?? '' : undefined;
if (theme === '' || wanted.some((word) => word.startsWith('-'))) {
	console.error(HELP);
	process.exit(wanted.includes('--help') ? 0 : 2);
}
const from = process.cwd(), out = join(frontend, 'test-results'), name = ['tour', theme, wanted.length && 'part'].filter(Boolean).join('-');
/** A stop is known by the part of the tour it is in and its name. */
const keyOf = (part, name) => `${part}: ${name}`;

let server;
try {
	await alone();
	lendPackages(frontend);
	server = serverProgram();
} catch (error) { console.error(error.constructor === Error ? error.message : error.stack); process.exit(1); }
process.env.WABI_SMOKE_SERVER_BINARY = server.path;
process.env.WABI_SMOKE_VITE_CACHE ??= join(out, '.pictures/vite');
process.chdir(frontend); // SvelteKit takes the working folder
// These need the packages of the app, and until now there may have been none.
const [{ chromium }, { startEmpty, usedDevice }, { screensOf }, { fillWorld }, walks] = await Promise.all(['playwright', './device.mjs', './screens.mjs', './world.mjs', './walk.mjs'].map((one) => import(one)));

const began = Date.now(), stops = new Map(), blocked = [];
const seconds = (since) => Math.round((Date.now() - since) / 1000);

/** What one can press on the page, unless something lies over it: place, size and name. */
const controlsOn = (page) => page.evaluate(() => [...document.querySelectorAll('button, a[href], input, textarea, select, summary, [role="button"], [role="tab"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="switch"]')].map((node) => {
	const { x, y, width, height } = node.getBoundingClientRect();
	if (width < 2 || height < 2 || !node.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null;
	const top = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, x + width / 2)), Math.min(innerHeight - 1, Math.max(0, y + height / 2)));
	if (!top || !(node.contains(top) || top.contains(node))) return null;
	// A field goes by the words beside it, not by what one can choose in it.
	const words = (label) => { const copy = label.cloneNode(true); for (const field of copy.querySelectorAll('input, select, textarea, button, svg')) field.remove(); return copy.textContent.trim(); };
	const called = (node.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => id && document.getElementById(id)).filter(Boolean);
	const name = node.getAttribute('aria-label') || (called.length ? called : [...node.labels ?? []]).map(words).join(' ').trim() || (node.matches('select') ? node.selectedOptions[0]?.text : node.innerText) || node.placeholder || node.title || node.tagName.toLowerCase();
	return [Math.round(x), Math.round(y), Math.round(width), Math.round(height), name.trim().replace(/\s+/g, ' ').slice(0, 60)];
}).filter(Boolean));

/** How much the page goes on below the window. A chat goes on for ever, so it does not count. */
const below = (page) => page.evaluate(() => {
	const lists = [...document.querySelectorAll('*')].filter((node) => {
		if (node.scrollHeight - node.clientHeight < 40 || node.clientWidth < innerWidth / 3 || !/auto|scroll/.test(getComputedStyle(node).overflowY) || !node.checkVisibility()) return false;
		const { x, y, width, height } = node.getBoundingClientRect();
		return node.contains(document.elementFromPoint(x + width / 2, Math.min(innerHeight, y + height) - 20)) && !node.querySelector('.message');
	});
	return Math.max(0, ...lists.map((node) => node.scrollHeight - node.clientHeight));
});

/** The window as it is now, as sharp as the device shows it, as a WebP file in letters. */
async function shoot(page) {
	const png = (await page.screenshot()).toString('base64');
	return desk.evaluate(async (png) => {
		const image = new Image();
		image.src = `data:image/png;base64,${png}`;
		await image.decode();
		const canvas = Object.assign(document.createElement('canvas'), { width: image.naturalWidth, height: image.naturalHeight });
		canvas.getContext('2d').drawImage(image, 0, 0);
		return canvas.toDataURL('image/webp', 0.8).split(',')[1];
	}, png);
}

/**
 * `stop(part, name, way, after)` for one page at one size: goes the way, takes the picture, and with `after` leaves
 * things the way the next stop needs them. When a way is blocked, the picture shows where, and `again` starts afresh.
 */
function stopsOf(size, page, again) {
	const stop = async (part, name, way, after) => {
		const key = keyOf(part, name);
		if (wanted.length && !wanted.some((words) => key.toLowerCase().includes(words.toLowerCase()))) return;
		await take(part, name, way, after);
	};
	stop.list = async (part, name, way) => {
		try { return await way(); } catch (problem) {
			await take(part, name, () => { throw problem; });
			return [];
		}
	};
	const take = async (part, name, way, after) => {
		const key = keyOf(part, name), start = Date.now(), remarks = [], say = (text) => remarks.push(text.trim());
		let error = '';
		// Buttons that only show under the mouse stay there for the picture.
		try { if (await way() !== 'keep') await page.mouse.move(-1, -1); } catch (problem) { error = String(problem.message ?? problem).split('\n').slice(0, 4).join(' ').slice(0, 300); }
		await settle(page, { patience: 8000, say }).catch((problem) => say(problem.message));
		const { width, height } = page.viewportSize();
		let shot;
		try {
			shot = { picture: await shoot(page), controls: error ? [] : await controlsOn(page), error };
			if (!stops.has(key)) stops.set(key, { part, name });
			stops.get(key)[size] = shot;
			// The window as people see it, and once more as high as the page.
			const rest = error ? 0 : await below(page), more = Math.min(3000, rest);
			if (more) {
				await page.setViewportSize({ width, height: height + more });
				await settle(page, { patience: 4000, say: () => {} }).catch(() => {});
				shot.whole = { picture: await shoot(page), controls: await controlsOn(page), height: height + more, cut: rest > more };
			}
		} catch (problem) {
			// A picture that fails costs this stop, not the rest of the walk. Without it the page is not a whole one.
			error ||= `no picture: ${String(problem.message).split('\n')[0]}`;
			if (shot) shot.error = error; else whole = false;
		}
		if (page.viewportSize().height !== height) await page.setViewportSize({ width, height }).catch(() => {});
		if (error) blocked.push(`${key}, ${size}: ${error}`);
		console.log(`${error ? 'BLOCKED' : '  ok   '} ${size.padEnd(8)} ${String(seconds(start)).padStart(3)} s  ${key}${[error, ...remarks].filter(Boolean).map((line) => `\n        ${line}`).join('')}`);
		await after?.().catch(() => {});
		// Twice, because without the app the rest of the walk is lost.
		if (error) await again?.().catch(again);
	};
	return stop;
}

const app = await startEmpty(chromium), desk = await app.browser.newPage(); // an empty page, which turns pictures into WebP
/** What stops here is on the page too, and the tour goes on with what comes next. */
let whole = true;
const go = (what, walk) => walk().catch((error) => {
	whole = false;
	blocked.push(`${what}, and all that comes after it there: ${String(error.message).split('\n')[0]}`);
	console.log(`BLOCKED ${what}: ${error.stack}`);
});
const { address } = app, patient = (page) => { page.setDefaultTimeout(12_000); page.setDefaultNavigationTimeout(90_000); return page; };
/** Walks in a window nobody is signed in to. */
const stranger = async (size, walk, more = {}) => {
	const context = await usedDevice(app, SIZES[size]);
	// Before somebody signs in, and for a guest, the browser knows the theme.
	if (theme) await context.addInitScript((theme) => localStorage.setItem('wabi-theme', JSON.stringify({ theme_id: theme, custom_theme: null })), theme);
	try { const page = patient(await context.newPage()); await walk({ page, stop: stopsOf(size, page), address, ...more }); } finally { await context.close(); }
};
let wrong = '';
try {
	if (theme) {
		const page = patient(await app.browser.newPage());
		await page.goto(address);
		const known = await page.evaluate(async () => Object.keys((await import('/src/lib/theme/themes.ts')).THEMES));
		await page.close();
		if (!known.includes(theme)) wrong = `There is no theme "${theme}". There are ${known.join(', ')}.`;
	}
	if (!wrong) await go('The tour', async () => {
		for (const size of Object.keys(SIZES)) await go(`A new server, ${size}`, () => stranger(size, walks.nobodyYet));
		const world = await fillWorld(app), { people } = world, { api } = app;
		console.log(`Night Crew is in after ${seconds(began)} s`);
		people.kim = await api.register('Kim Duval', { handle: 'kim' });
		const wear = (person) => theme && api('/user/theme', { token: person.token, body: { theme_id: theme, custom_theme: null, theme_ambient: null } });
		for (const person of Object.values(people)) await wear(person);
		/** The walk of somebody who is signed in, with a sign-in of its own: a tour takes longer than one lasts. */
		const signedIn = async (size, walk, who, person, options) => {
			const context = await usedDevice(app, SIZES[size]);
			if (theme) await context.addInitScript((theme) => localStorage.setItem('wabi-theme', JSON.stringify({ theme_id: theme, custom_theme: null })), theme);
			try {
				const page = patient(await app.tab(context, person, options));
				// Not for a guest: loading the page again ends their visit.
				const again = async () => { await page.goto(address); await page.locator('.main-content .chat-surface').waitFor({ timeout: 60_000 }); await settle(page, { say: () => {} }); };
				await walk({ page, open: screensOf(page, world, who), stop: stopsOf(size, page, options.guest ? undefined : again), phone: size === 'phone', world, address });
			} finally { await context.close(); }
		};
		for (const size of Object.keys(SIZES)) {
			await go(`Before signing in, ${size}`, () => stranger(size, walks.signedOut, { app, world }));
			for (const [walk, who] of [[walks.newcomer, 'kim'], [walks.member, 'theo'], [walks.owner, 'mira']]) {
				await go(`The walk of ${people[who].name}, ${size}`, async () => signedIn(size, walk, who, await api.signIn(people[who].name), { shell: who !== 'kim' }));
			}
		}
		// Last, because a server that lets guests in says so on its first page.
		await go('A guest', async () => {
			await world.ask('/admin/policies/auth_policy', 'mira', { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false });
			for (const size of Object.keys(SIZES)) {
				const { status, body } = await api('/auth/guest', { body: { username: size === 'phone' ? 'Robin' : 'Alex' } });
				if (status !== 200) throw new Error(`The server lets no guest in: ${status} ${JSON.stringify(body)}`);
				const person = { id: body.user.id, name: body.user.username, token: body.accessToken, refresh: body.refreshToken ?? '', origin: app.server.origin };
				await signedIn(size, walks.guest, 'guest', person, { guest: true });
			}
		});
	});
	whole &&= app.browser.isConnected();
} finally { await app.stop(); }
if (wrong) { console.error(wrong); process.exit(1); }
if (!stops.size && !blocked.length) { console.error(`No screen has "${wanted.join('" or "')}" in its name.`); process.exit(1); }

// The page wants what belongs together in one place, though the walk came by there twice.
const parts = [...new Set([...stops.values()].map(({ part }) => part))], all = parts.flatMap((part) => [...stops.values()].filter((stop) => stop.part === part));
const about = { blocked, only: wanted.join(' '), commit: git(['rev-parse', '--short=9', 'HEAD']), day: new Date().toISOString().slice(0, 10), theme: theme ?? '', sizes: Object.fromEntries(Object.entries(SIZES).map(([size, { viewport }]) => [size, viewport])) };
// A tour that broke off leaves the last good page alone.
const file = whole ? name : `${name}-broken-off`, target = join(out, `${file}.html`), folder = join(out, file);
rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
// The page holds all it needs. The same pictures lie beside it as files, for whoever cannot open a page.
for (const [index, stop] of all.entries()) {
	const base = `${String(index + 1).padStart(3, '0')}-${keyOf(stop.part, stop.name).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
	for (const size of Object.keys(SIZES)) for (const [shot, kind] of [[stop[size], ''], [stop[size]?.whole, '-whole']]) if (shot) writeFileSync(join(folder, `${base}-${size}${kind}.webp`), Buffer.from(shot.picture, 'base64'));
}
writeFileSync(target, readFileSync(new URL('./tour-page.html', import.meta.url), 'utf8').replace('/*TOUR*/null', () => JSON.stringify({ about, stops: all }).replaceAll('<', '\\u003c')));
const remark = remarkOn('The tour', server);
console.log(`\n${relative(from, target)}  ${all.length} screens in ${Math.ceil(seconds(began) / 60)} minutes. Open it in a browser. The pictures are also files, in ${relative(from, folder)}/${remark ? `\n\n${remark}` : ''}`);
if (blocked.length) console.error(`\n${blocked.length} ways were blocked. The page shows where:\n${blocked.join('\n')}`);
process.exit(blocked.length ? 1 : 0);
