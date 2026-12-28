// GOOD TEST. Caught: pages in Admin ran up to 135px off the right edge of a 320px phone. Fixed
//   in 9210e5390.
// Full application, real isolated WabiDB + HTTP/socket server, headful Chromium.
// No live account, host service restart, microphone acquisition or Lore binary.
// Run AFTER checks/builds: node scripts/workspace-browser-smoke.mjs [part …]
// Parts: pins, settings, delivery, composer, admin, admin-actions, navigation, panels (default: all).
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { createServer } from './browser-check-setup.mjs';
import { chromium } from 'playwright';
import { probePanelPersistence, runPanelPolishChecks } from './panel-polish-checks.mjs';
import { runComposerSettingsChecks } from './composer-settings-polish-checks.mjs';
import { runAdminPolishChecks } from './admin-polish-checks.mjs';
import { runAdminActionsChecks } from './admin-actions-browser-checks.mjs';
import { runComposerSendChecks } from './composer-send-polish-checks.mjs';
import { runMessageDeliveryAppChecks } from './message-delivery-app-checks.mjs';
import { openWorkspace, waitForAppShell, WORKSPACES } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-workspace-smoke-');
const listener = net.createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const backend = `http://127.0.0.1:${port}`;
const server = spawn(process.env.WABI_SMOKE_SERVER_BINARY || fileURLToPath(new URL('../../target/release/wabi-server', import.meta.url)),
	['--data-dir', `${scratch}/data`, '--host', '127.0.0.1', '--port', String(port)],
	{ cwd: scratch, env: { PATH: process.env.PATH, WABI_LOG_DIR: `${scratch}/logs` }, stdio: ['ignore', 'pipe', 'pipe'] });
const log = createWriteStream(`${scratch}/server.log`, { mode: 0o600 });
server.stdout.pipe(log); server.stderr.pipe(log);
let browser, vite, page;
try {
	let healthy = false;
	for (let attempt = 0; attempt < 100; attempt++) {
		if (server.exitCode !== null) throw new Error(`Isolated server exited: ${scratch}`);
		try { healthy = (await fetch(`${backend}/readyz`)).ok; } catch { /* starting */ }
		if (healthy) break;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.ok(healthy, 'isolated backend ready');
	const registered = await fetch(`${backend}/api/auth/register`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'workspace_fixture', password: 'Local-fixture-only-9825!' })
	});
	assert.equal(registered.status, 200);
	const account = await registered.json();
	account.password = 'Local-fixture-only-9825!';
	const memberResponse = await fetch(backend + '/api/auth/register', {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'admin_member_fixture', password: 'Local-member-only-9825!' }),
	});
	assert.equal(memberResponse.status, 200);
	const member = await memberResponse.json();
	member.password = 'Local-member-only-9825!';
	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	// GitHub's machines sometimes leave the More menu open after Escape; it never happened anywhere else.
	// Keep the last Escapes and the code that took each, for the report when a check fails.
	await page.addInitScript(() => {
		const keys = window.__escapes = [];
		window.addEventListener('keydown', event => {
			if (event.key !== 'Escape') return;
			keys.push({ at: Math.round(performance.now()), tooltips: [...document.querySelectorAll('.w-tip:not([hidden])')].map(tip => tip.textContent),
				menus: document.querySelectorAll('[role="menu"]').length, focus: document.activeElement?.outerHTML.slice(0, 120), takenBy: [] });
			keys.splice(0, keys.length - 4);
		}, true);
		for (const name of ['stopPropagation', 'stopImmediatePropagation']) {
			const original = Event.prototype[name];
			Event.prototype[name] = function () {
				if (this.type === 'keydown' && this.key === 'Escape') keys.at(-1)?.takenBy.push(new Error(name).stack.split('\n').slice(2, 4).join(' ').trim());
				return original.call(this);
			};
		}
	});
	page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(90_000);
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	const signIn = ({ backend, account }) => {
		const scope = encodeURIComponent(backend);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, account.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
	};
	await page.addInitScript(signIn, { backend, account });
	await page.goto(origin, { waitUntil: 'networkidle' });
	await waitForAppShell(page);
	const closeRightPanel = () => page.evaluate(async () => (await import('/src/lib/layoutStore.ts')).layoutStore.closeRightPanel());
	const startAgain = async () => { await page.reload({ waitUntil: 'networkidle' }); await waitForAppShell(page); await closeRightPanel(); };
	const parts = {
		async pins() {
			console.log('PIN PERSISTENCE PROBE', await probePanelPersistence(page));
			await closeRightPanel();
		},
		settings: () => runComposerSettingsChecks(page),
		delivery: () => runMessageDeliveryAppChecks(page),
		async composer() {
			await runComposerSendChecks(page, account);
			// Its fixtures retire the account generation while replacing transports: go on with a real
			// fresh SocketManager rather than expect retired channel listeners to take new DM events.
			await startAgain();
		},
		admin: () => runAdminPolishChecks(page, scratch),
		async 'admin-actions'() {
			// Only now: a new forum sorted first would become the first room the composer parts open.
			const adminChannels = [];
			for (const channelType of ['text', 'forum', 'wiki', 'voice']) {
				const created = await fetch(backend + '/api/channels', {
					method: 'POST', headers: { Authorization: 'Bearer ' + account.accessToken, 'Content-Type': 'application/json' },
					body: JSON.stringify({ name: 'admin_' + channelType + '_fixture', channel_type: channelType })
				});
				assert.equal(created.status, 200);
				adminChannels.push({ ...await created.json(), type: channelType });
			}
			await startAgain();
			await openWorkspace(page, WORKSPACES.chat);
			await runAdminActionsChecks(page, scratch, { backend, account, member, adminChannels });
		},
		navigation: () => runNavigationChecks(),
		panels: () => runPanelPolishChecks(page, scratch)
	};

	async function runNavigationChecks() {
		const folio = page.locator('.stage-bar .w-folio');
		const more = folio.locator('.w-folio__more-wrap button').first();
		const moreMenu = page.getByRole('menu', { name: 'More' });
		const focused = locator => locator.evaluate(node => node === document.activeElement);
		await openWorkspace(page, WORKSPACES.chat);
		const anchor = await folio.boundingBox();
		async function choose(name) {
			const target = WORKSPACES[name];
			const onBar = await folio.locator(`[role="tab"][data-view="${target.view}"]`).isVisible();
			await openWorkspace(page, target);
			const control = onBar ? folio.locator(`[role="tab"][data-view="${target.view}"]`) : more;
			assert.ok(await focused(control), `${name}: focus stays on the control that opened it`);
			const box = await folio.boundingBox();
			assert.equal(box.x, anchor.x, `${name}: stable x`);
			assert.equal(box.y, anchor.y, `${name}: stable y`);
		}
		for (const [name, surface] of [['planner', '.planner-surface'], ['files', '.files-workspace'], ['whiteboard', '.whiteboard-surface'],
			['project', '.project-workspace, .lore-workspace'], ['notes', '.notes-workspace']]) {
			await choose(name);
			await page.locator(surface).filter({ visible: true }).first().waitFor();
		}
		const notes = await page.locator('.notes-workspace').boundingBox();
		assert.ok(notes.y + notes.height <= 900, 'Notes fits remaining viewport height');
		await page.screenshot({ path: `${scratch}/notes-desktop.png` });
		await choose('calls');
		await page.locator('.chat-surface .calls').waitFor();
		await choose('chat');
		for (const name of ['reader', 'model', 'map', 'media', 'chat']) await choose(name);

		// Keyboard: one tab stop, arrows move along the bar, Enter opens, and More gives focus back.
		const chatTab = folio.locator('[role="tab"][data-view="messages"]');
		await chatTab.focus();
		await page.keyboard.press('ArrowLeft');
		const last = folio.locator('[role="tab"]').filter({ visible: true }).last();
		assert.ok(await focused(last), 'ArrowLeft wraps to the last tab');
		await page.keyboard.press('Home');
		assert.ok(await focused(chatTab), 'Home returns to the first tab');
		assert.equal(await folio.locator('[role="tab"][tabindex="0"]').count(), 1, 'the bar is one tab stop');
		const notesTab = folio.locator('[role="tab"][data-view="notes"]');
		await notesTab.focus();
		await page.keyboard.press('Enter');
		await page.locator('.notes-workspace').waitFor();
		assert.ok(await focused(notesTab), 'keyboard selection retains focus');
		await more.focus();
		await page.keyboard.press('ArrowDown');
		await moreMenu.waitFor();
		await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]')); // the menu takes focus
		await page.waitForFunction(() => !document.querySelector('.w-tip:not([hidden])')); // the Notes tab's tooltip would take the Escape
		await page.keyboard.press('Escape');
		await moreMenu.waitFor({ state: 'hidden' });
		assert.equal(await more.getAttribute('aria-expanded'), 'false');
		assert.ok(await focused(more), 'Escape restores focus');
		await more.click();
		await moreMenu.waitFor();
		await page.mouse.click(700, 600);
		await moreMenu.waitFor({ state: 'hidden' });
		assert.equal(await more.getAttribute('aria-expanded'), 'false', 'outside press dismisses More');
		await more.click();
		await moreMenu.waitFor();
		await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]')); // the menu takes focus
		await page.screenshot({ path: `${scratch}/more-desktop.png` });
		await page.keyboard.press('Escape');
		await moreMenu.waitFor({ state: 'hidden' }); // it covers the bar while it is open
		const callsTab = folio.locator('[role="tab"][data-view="voice"]');
		const hoverBounds = await callsTab.boundingBox();
		await callsTab.hover();
		await callsTab.evaluate(node => node.getAnimations().forEach(animation => animation.updatePlaybackRate(0.1)));
		await page.screenshot({ path: `${scratch}/folio-hover-slow.png` });
		assert.deepEqual(await callsTab.boundingBox(), hoverBounds, 'hover does not move or resize targets at 10% playback');

		// Docking consumes center-pane width; test the actual pinned People panel.
		await page.setViewportSize({ width: 1000, height: 800 });
		const people = page.getByRole('group', { name: 'Panel rail' }).getByRole('button', { name: 'People', exact: true });
		if (await people.getAttribute('aria-pressed') !== 'true') await people.click();
		const pinned = page.locator('.right-panel.is-pinned');
		await pinned.waitFor();
		// The panel takes its width from the bar, which then moves the tabs that no longer fit into More.
		let tabs;
		do {
			tabs = await folio.locator('[role="tab"]').filter({ visible: true }).count();
			await page.waitForTimeout(300);
		} while (tabs !== await folio.locator('[role="tab"]').filter({ visible: true }).count());
		for (const name of ['files', 'whiteboard', 'notes']) {
			await openWorkspace(page, WORKSPACES[name]);
			assert.equal(await pinned.count(), 1, 'switching workspaces preserves the pinned panel');
		}
		for (const viewport of [{ width: 1000, height: 800 }, { width: 390, height: 844 }, { width: 360, height: 640 }]) {
			// Reset the fixture between docking and phone sizes. Phone panels intentionally overlay the
			// center; this is not an unpin test.
			if (viewport.width === 390) { await page.mouse.move(10, 10); await closeRightPanel(); }
			await page.setViewportSize(viewport);
			const phone = viewport.width < 769;
			const opener = phone ? page.locator('.stage-bar .w-folio-trigger') : more;
			const list = phone ? page.getByRole('dialog', { name: 'Workspaces' }) : moreMenu;
			await opener.click();
			await list.waitFor();
			await list.evaluate(node => Promise.all(node.getAnimations({ subtree: true }).filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished.catch(() => {}))));
			const box = await list.boundingBox();
			assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, 'the list stays inside the window');
			assert.ok(box.y >= 0 && box.y + box.height <= viewport.height, 'the list stays within the viewport');
			const options = list.getByRole(phone ? 'button' : 'menuitemradio');
			// The phone lists all 15 workspaces, its three side panels and the sheet's own close button.
			if (phone) assert.equal(await list.locator('.w-folio-sheet__row').count(), 18);
			else assert.ok(await options.count() > 0);
			for (const option of phone ? await list.locator('.w-folio-sheet__row').all() : await options.all()) {
				await option.scrollIntoViewIfNeeded();
				const rect = await option.boundingBox();
				if (phone) assert.ok(rect.height >= 44 && rect.width >= 44, 'touch targets >=44px');
				assert.ok(await option.evaluate(node => { const b = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); }), 'option receives pointer hits');
			}
			await page.screenshot({ path: `${scratch}/workspaces-${viewport.width}.png` });
			await page.keyboard.press('Escape');
			await list.waitFor({ state: 'hidden' });
		}
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await page.evaluate(async () => (await import('/src/lib/theme/themeStore.ts')).themeStore.setThemeId('light'));
		await more.click();
		await moreMenu.waitFor();
		await page.waitForFunction(() => document.activeElement?.closest('[role="menu"]'));
		await page.screenshot({ path: `${scratch}/more-light.png` });
		assert.ok(await more.evaluate(node => getComputedStyle(node).transitionDuration.split(',').every(duration => parseFloat(duration) <= 0.001)), 'reduced motion honored (including the global near-zero override)');
		await page.keyboard.press('Escape');
		await runTouchChecks();
	}

	async function runTouchChecks() {
		const touch = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
		touch.setDefaultTimeout(15000); touch.setDefaultNavigationTimeout(90_000);
		touch.on('pageerror', error => errors.push(error.message));
		await touch.addInitScript(signIn, { backend, account });
		// Exercise the lazy-load error boundary in a fresh module realm.
		await touch.route('**/ProjectWorkspace.svelte*', route => route.abort());
		await touch.goto(origin, { waitUntil: 'networkidle' });
		await openWorkspace(touch, WORKSPACES.notes);
		await touch.locator('.notes-workspace').waitFor();
		await openWorkspace(touch, WORKSPACES.project);
		await touch.getByRole('alert').filter({ hasText: "Couldn't load Project" }).waitFor();
		// The way out is the same as everywhere: the workspace list still works.
		await openWorkspace(touch, WORKSPACES.chat);
		await touch.locator('.chat-container').waitFor();
		await touch.close();
	}

	const requested = process.argv.slice(2);
	for (const name of requested) assert.ok(name in parts, `Unknown part ${name}; there are ${Object.keys(parts).join(', ')}`);
	for (const [name, run] of Object.entries(parts)) {
		if (requested.length && !requested.includes(name)) continue;
		await run();
		console.log(`PART PASSED: ${name}`);
	}
	assert.deepEqual(errors, [], 'no uncaught application errors');
	console.log(JSON.stringify({ status: 'passed', evidence: scratch, parts: requested.length ? requested : Object.keys(parts) }));
} catch (error) {
	await page?.screenshot({ path: `${scratch}/failure.png` }).catch(() => {});
	// What could have taken a key or a press: an open menu, a visible tooltip, the focused element.
	const seen = await page?.evaluate(() => ({
		menus: [...document.querySelectorAll('[role="menu"]')].map((menu) => menu.getAttribute('aria-label')),
		tooltips: [...document.querySelectorAll('.w-tip:not([hidden])')].map((tip) => tip.textContent),
		focus: document.activeElement?.outerHTML.slice(0, 160),
		escapes: window.__escapes
	})).catch(() => null);
	console.error(`On screen: ${JSON.stringify(seen)}`);
	console.error(`Evidence: ${scratch}`);
	throw error;
} finally {
	await browser?.close();
	await vite?.close();
	if (server.exitCode === null) { server.kill('SIGTERM'); await once(server, 'exit'); }
	log.end();
}
