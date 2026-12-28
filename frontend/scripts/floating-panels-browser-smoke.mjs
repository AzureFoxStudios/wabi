// GOOD TEST. Caught: the row of a message just sent was rebuilt when the server confirmed it, so
//   a click on its buttons was lost. Fixed in 3b0a7a757.
// Companion panels in windows, driven by a real pointer and keyboard in headful Chromium: out of the
// dock, along an edge, cancelled, moved by keys, kept over a reload and a phone width, docked on the
// rail, and in a browser window of their own.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { waitForAppShell } from './smoke-shell.mjs';
import { waitForState } from './office-state-wait.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-floating-panels-');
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
	let ready = false;
	for (let attempt = 0; attempt < 150 && !ready; attempt++) {
		if (server.exitCode !== null) throw new Error(`Isolated backend exited: ${scratch}`);
		try { ready = (await fetch(`${backend}/readyz`)).ok; } catch { /* starting */ }
		if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.ok(ready, 'isolated backend ready');
	const registration = await fetch(`${backend}/api/auth/register`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'floating_fixture', password: 'Local-floating-fixture-4417!' })
	});
	assert.equal(registration.status, 200);
	const account = await registration.json();
	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
	page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(15_000); page.setDefaultNavigationTimeout(90_000);
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	await page.addInitScript(({ backend, account }) => {
		// A window opened by the app gets its session from the app, never from this script.
		if (window.opener) return;
		const scope = encodeURIComponent(backend);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, account.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { backend, account });
	const boot = async () => {
		await waitForAppShell(page);
		await waitForState(page, async () => (await import('/src/lib/layoutStoreStates.ts')).layoutLoaded);
	};
	await page.goto(origin, { waitUntil: 'networkidle' });
	await boot();
	await page.evaluate(async () => {
		const { layoutStore } = await import('/src/lib/layoutStore.ts');
		layoutStore.closeRightPanel();
		layoutStore.pinPanel('users');
	});

	const docked = page.locator('.right-panel.is-pinned');
	const float = page.locator('.float[data-panel-id="users"]');
	const place = async () => {
		const box = await float.boundingBox();
		return Object.fromEntries(Object.entries(box).map(([key, value]) => [key, Math.round(value)]));
	};
	/** Press on the locator's header, go there in steps like a hand does, and hold. */
	const grab = async (header, x, y) => {
		const box = await header.boundingBox();
		await page.mouse.move(box.x + 60, box.y + box.height / 2);
		await page.mouse.down();
		await page.mouse.move(x, y, { steps: 14 });
		await page.waitForTimeout(60);
	};
	const head = float.locator('.float__head');

	// Escape in the middle of lifting a panel out puts it back where it was.
	await docked.waitFor();
	const dockHead = docked.locator('header, .w-panel__head').first();
	await grab(dockHead, 620, 320);
	await float.waitFor();
	await page.keyboard.press('Escape');
	await page.mouse.up();
	await docked.waitFor();
	assert.equal(await float.count(), 0, 'Escape returns the panel to the dock');

	// Dropped over the page, it stays there and the dock closes.
	await grab(dockHead, 620, 320);
	await page.mouse.up();
	await float.waitFor();
	assert.equal(await docked.count(), 0, 'a floating panel leaves the dock');
	const dropped = await place();
	assert.ok(dropped.x > 300 && dropped.x < 700, `it lands under the pointer: ${JSON.stringify(dropped)}`);

	// Arrow keys on its title move it; with Shift they size it.
	await float.locator('.float__handle').focus();
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('ArrowDown');
	assert.deepEqual(await place(), { ...dropped, x: dropped.x + 16, y: dropped.y + 16 }, 'arrow keys move the window');
	await page.keyboard.press('Shift+ArrowRight');
	assert.deepEqual(await place(), { ...dropped, x: dropped.x + 16, y: dropped.y + 16, width: dropped.width + 16 }, 'Shift and an arrow key resize it');

	// The page's left edge takes half the page; pulling it away gives the old size back.
	const own = await place();
	const pageLeft = await page.evaluate(async () => (await import('/src/lib/windowing/floatingPanelStore.ts')).getWorkArea().x);
	await grab(head, pageLeft + 6, 450);
	await page.mouse.up();
	assert.match(await float.getAttribute('class'), /is-snapped/, 'an edge snaps it');
	assert.ok((await place()).height > own.height, 'a snapped panel fills the edge');
	await grab(head, 640, 300);
	await page.mouse.up();
	const pulled = await place();
	assert.deepEqual([pulled.width, pulled.height], [own.width, own.height], 'pulling it away restores its size');

	// The place is this device's: it survives a reload, and a phone width in between.
	await page.waitForTimeout(400);
	await page.reload({ waitUntil: 'networkidle' });
	await boot();
	await float.waitFor();
	assert.deepEqual(await place(), pulled, 'a reload keeps the place');
	await page.setViewportSize({ width: 390, height: 844 });
	await page.waitForFunction(() => document.documentElement.dataset.shell === 'mobile');
	assert.equal(await page.locator('.float:visible').count(), 0, 'nothing floats on a phone');
	await page.setViewportSize({ width: 1440, height: 900 });
	await float.waitFor();
	assert.deepEqual(await place(), pulled, 'a phone width in between keeps the place');

	// Dropped on the rail, it docks.
	const rail = await page.locator('.rail').boundingBox();
	await grab(head, rail.x + rail.width / 2, 420);
	await page.mouse.up();
	await docked.waitFor();
	assert.equal(await float.count(), 0, 'the rail takes it back');

	// A window of its own shows the panel without asking for a second sign-in, and closing it from
	// the inside puts the panel back beside the page.
	await docked.getByRole('button', { name: 'Float over the page', exact: true }).click();
	await float.waitFor();
	const [popup] = await Promise.all([
		page.waitForEvent('popup'),
		float.locator('.w-panel__acts button').filter({ has: page.locator('svg') }).nth(await float.locator('.w-panel__acts button').evaluateAll(all => all.findIndex(node => /window/i.test(node.getAttribute('aria-label') ?? '')))).click()
	]);
	popup.setDefaultTimeout(20_000);
	await popup.getByText('floating_fixture').first().waitFor();
	assert.equal(await popup.locator('input[autocomplete="current-password"]').count(), 0, 'no second sign-in');
	await float.waitFor({ state: 'detached' });
	await popup.getByRole('button', { name: /beside/i }).click();
	await docked.waitFor();
	assert.ok(popup.isClosed() || await popup.waitForEvent('close').then(() => true), 'its window closes');

	// The Scratchpad is a panel too: the shortcut floats it with the caret in it, the tray steps
	// aside, and what was typed is in the tray once it is put back.
	const pad = page.locator('.float[data-panel-id="scratchpad"]');
	await page.keyboard.press('Control+Shift+N');
	await pad.locator('textarea').waitFor();
	await page.waitForFunction(() => document.activeElement?.classList.contains('scratchpad-input'));
	await page.keyboard.type('Cone 9 on Thursday');
	await pad.getByText('Saved on this device').waitFor();
	const tray = page.locator('.scratch-tray');
	assert.equal(await tray.locator('textarea').count(), 0, 'one editor of the note at a time');
	await tray.getByRole('button', { name: 'Put the scratchpad back here' }).click();
	await pad.waitFor({ state: 'detached' });
	await tray.locator('textarea').waitFor();
	assert.equal(await tray.locator('textarea').inputValue(), 'Cone 9 on Thursday', 'its words come back with it');
	await tray.getByRole('button', { name: 'Float the scratchpad over the page' }).click();
	await pad.locator('textarea').waitFor();
	assert.equal(await pad.locator('textarea').inputValue(), 'Cone 9 on Thursday');
	await page.waitForTimeout(400);
	const lifted = await pad.boundingBox();
	assert.ok(lifted.y + lifted.height <= 900 - 80, `it lands above the footer band: ${JSON.stringify(lifted)}`);
	await page.screenshot({ path: `${scratch}/scratchpad.png` });
	assert.ok(lifted.x + lifted.width <= 1440, `and inside the window: ${JSON.stringify(lifted)}`);

	// In a window of its own it still opens the whole note, in the main window.
	const [padWindow] = await Promise.all([
		page.waitForEvent('popup'),
		pad.getByRole('button', { name: /own window|window of its own/i }).click()
	]);
	padWindow.setDefaultTimeout(20_000);
	await padWindow.locator('textarea').waitFor();
	assert.equal(await padWindow.locator('textarea').inputValue(), 'Cone 9 on Thursday');
	await padWindow.getByRole('button', { name: 'Open full note' }).click();
	await page.locator('.note-heading').waitFor();
	await padWindow.close();

	// A chat takes what is being written along when it floats and when it docks: the new editor opens
	// before the old one is gone. Sending comes last, once the old one has taken itself down.
	await page.evaluate(async () => {
		const { channels } = await import('/src/lib/channelStore.ts');
		let all; channels.subscribe(value => { all = value; })();
		(await import('/src/lib/layoutStore.ts')).layoutStore.closeRightPanel();
		(await import('/src/lib/channelDockPanels.ts')).openChannelInDock(all.find(channel => channel.type === 'text'));
	});
	const chatDock = page.locator('.right-panel'), chatFloat = page.locator('.float[data-panel-id^="channel:"]');
	const field = place => place.locator('.composer__input');
	// The row of a message sent here stays when the server confirms it: built again, it would lose
	// the pointer, the focus and a click that was on its way.
	await field(chatDock).waitFor();
	const removedRows = await page.evaluateHandle(() => {
		const removed = [];
		new MutationObserver(changes => {
			for (const change of changes) for (const node of change.removedNodes) if (node.classList?.contains('message')) removed.push(node.className);
		}).observe(document.querySelector('.right-panel'), { childList: true, subtree: true });
		return removed;
	});
	await field(chatDock).fill('What goes in first?');
	await field(chatDock).press('Enter');
	const asked = chatDock.locator('.message').filter({ hasText: 'What goes in first?' }).first();
	await asked.waitFor();
	await chatDock.locator('.message[data-message-id^="msg_"]:not(.is-sending)').filter({ hasText: 'What goes in first?' }).waitFor();
	assert.deepEqual(await removedRows.evaluate(rows => rows), [], 'the row of a sent message stays on the page');
	await asked.hover();
	await asked.getByRole('button', { name: /more/i }).first().click();
	await page.getByRole('menuitem', { name: 'Reply', exact: true }).click();
	await field(chatDock).fill('The tall jars, then');
	await chatDock.locator('.composer input[type="file"]').first().setInputFiles({ name: 'kiln-plan.txt', mimeType: 'text/plain', buffer: Buffer.from('shelf one') });
	const draftIn = async place => {
		await field(place).waitFor();
		assert.equal(await field(place).inputValue(), 'The tall jars, then', 'the text came along');
		await place.locator('.reply-bar').getByText('What goes in first?').waitFor();
		await place.locator('.composer').getByText('kiln-plan.txt').first().waitFor();
	};
	await draftIn(chatDock);
	const grounds = await chatDock.locator('.chat-container').evaluate(chat => [chat, chat.querySelector('.stream-day')].map(node => getComputedStyle(node).backgroundColor));
	assert.equal(grounds[1], grounds[0], 'the day line has the ground of its chat');
	await chatDock.getByRole('button', { name: 'Float over the page', exact: true }).click();
	await draftIn(chatFloat);
	await page.waitForTimeout(400);
	await draftIn(chatFloat);
	await chatFloat.getByRole('button', { name: /beside/i }).click();
	await draftIn(chatDock);
	await page.waitForTimeout(400);
	await chatDock.locator('.composer__send').click();
	await page.waitForFunction(() => document.querySelector('.right-panel .composer__input')?.value === '');
	const sent = chatDock.locator('.message').filter({ hasText: 'The tall jars, then' });
	await sent.first().waitFor();
	assert.equal(await sent.count(), 1, 'it is sent once');
	await chatDock.locator('.message').filter({ hasText: 'kiln-plan.txt' }).first().waitFor();
	assert.equal(await chatDock.locator('.reply-bar').count(), 0);

	assert.deepEqual(errors, [], 'no uncaught errors');
	console.log('PASS: floating panels drag, cancel, snap, nudge, persist, dock and open in a window of their own, with their drafts; the Scratchpad floats and goes back with its words');
} catch (error) {
	await page?.screenshot({ path: `${scratch}/failure.png` }).catch(() => {});
	console.error(`Evidence: ${scratch}`);
	throw error;
} finally {
	await browser?.close();
	await vite?.close();
	if (server.exitCode === null) server.kill('SIGTERM');
	log.end();
}
