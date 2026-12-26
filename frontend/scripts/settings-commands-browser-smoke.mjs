// Real application and isolated backend. Settings commands typed in a room change the look at once,
// offer Undo, are kept after a reload, and never leave the browser as text.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { createServer } from './browser-check-setup.mjs';
import { chromium } from 'playwright';
import { WORKSPACES, openWorkspace } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-settings-commands-');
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
let browser, vite;
try {
	let ready = false;
	for (let attempt = 0; attempt < 150; attempt++) {
		if (server.exitCode !== null) throw new Error(`Isolated backend exited: ${scratch}`);
		try { ready = (await fetch(`${backend}/readyz`)).ok; } catch { /* starting */ }
		if (ready) break;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.ok(ready, 'isolated backend ready');
	const response = await fetch(`${backend}/api/auth/register`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'command_owner', password: 'Local-command-fixture-9825!' })
	});
	assert.equal(response.status, 200);
	const account = await response.json();
	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(20_000); page.setDefaultNavigationTimeout(90_000);
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	// Everything the page sends: live connection and requests alike.
	const sent = [];
	page.on('websocket', socket => socket.on('framesent', ({ payload }) => sent.push(String(payload))));
	page.on('request', request => { const body = request.postData(); if (body) sent.push(body); });
	await page.addInitScript(({ backend, account }) => {
		if (sessionStorage.getItem('commands-fixture-seeded')) return;
		sessionStorage.setItem('commands-fixture-seeded', '1');
		const scope = encodeURIComponent(backend);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, account.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { backend, account });
	await page.goto(origin, { waitUntil: 'networkidle' });
	await openWorkspace(page, WORKSPACES.chat); // the owner of a new server lands on its Welcome page

	const field = page.locator('textarea.composer__input').first();
	const rows = page.locator('.command-palette [role=option]');
	const toast = page.locator('.w-toast');
	const look = () => page.evaluate(() => {
		const root = document.documentElement;
		return { theme: root.dataset.theme, scale: Number(root.style.getPropertyValue('--app-font-scale')), size: Number(root.style.getPropertyValue('zoom')) || 1, density: root.dataset.messageDensity, lang: root.lang };
	});
	const until = async (what, check) => {
		for (const end = Date.now() + 20_000; ; await new Promise(resolve => setTimeout(resolve, 50))) {
			const now = await look();
			if (check(now)) return now;
			if (Date.now() > end) throw new Error(`${what}: still ${JSON.stringify(now)}`);
		}
	};
	const typed = async (line) => { await field.click(); await field.fill(''); await field.pressSequentially(line); };
	const run = async (line) => { await typed(line); await field.press('Enter'); };

	await field.waitFor();
	const start = await look();

	// The list: the command's name first, then its choices, then the one that is typed.
	await typed('/app');
	await rows.filter({ hasText: '/appearance' }).waitFor();
	await field.press('Enter');
	assert.equal(await field.inputValue(), '/appearance ');
	assert.ok(await rows.count() > 20, 'every theme and moving background is listed');
	await page.screenshot({ path: `${scratch}/choices.png` });
	await field.pressSequentially('-jok');
	assert.equal(await rows.count(), 1);
	await field.press('Enter');
	await until('Joker goes on', now => now.theme === 'joker');
	assert.equal(await field.inputValue(), '', 'the field is empty again');
	await toast.getByRole('button').click();
	await until('Undo brings the first theme back', now => now.theme === start.theme);

	// The person's own four examples, as typed.
	await run('/appearance -joker');
	await until('Joker goes on', now => now.theme === 'joker');
	await page.screenshot({ path: `${scratch}/joker.png` });
	await run('/font 16');
	await until('text of 16 px', now => Math.abs(now.scale - 16 / 15) < 0.001);
	assert.equal(await field.evaluate(node => Math.round(parseFloat(getComputedStyle(node).fontSize) * 10) / 10), 16, 'text in the message box is 16 px');
	await run('/UI size -XBig');
	await until('XBig', now => now.size === 1.25);
	await run('/settings');
	const settings = page.locator('.settings-frame');
	await settings.waitFor({ timeout: 60_000 });
	await page.keyboard.press('Escape');
	await settings.waitFor({ state: 'detached' });
	await run('/settings audio');
	await page.locator('#settings-tab-audio[aria-selected=true]').waitFor();
	await page.keyboard.press('Escape');
	await settings.waitFor({ state: 'detached' });

	// The arrows choose from the list, and a click does too.
	await typed('/ui size ');
	await field.press('ArrowDown');
	await field.press('Enter');
	await until('the second size', now => now.size === 1);
	await typed('/density ');
	await rows.filter({ hasText: '-compact' }).click();
	await until('compact', now => now.density === 'compact');
	await run('/language -thai');
	await until('Thai', now => now.lang === 'th');
	await run('/language english');
	await until('English', now => now.lang === 'en');

	// What cannot be done is said here, and the line stays to be mended.
	for (const line of ['/font 99', '/appearance -jokr', '/density huge']) {
		await run(line);
		await page.locator('.w-toast').waitFor();
		assert.equal(await field.inputValue(), line);
	}
	await run('/mute');
	await page.locator('.w-toast').getByText('not in a call').waitFor();
	assert.ok(Math.abs((await look()).scale - 16 / 15) < 0.001, 'a size out of range changes nothing');

	// Kept after a reload: the theme by the account, the rest by this browser.
	await page.reload({ waitUntil: 'networkidle' });
	await openWorkspace(page, WORKSPACES.chat);
	await until('kept', now => now.theme === 'joker' && now.density === 'compact');

	// Nothing typed went out, and none of it stands in the room.
	await field.waitFor();
	const lines = ['/settings', '/settings audio', '/appearance -jok', '/appearance -joker', '/font 16', '/font 99', '/UI size', '/ui size', '/density', '/language', '/mute'];
	const leaked = sent.filter(text => lines.some(line => text.includes(`"${line}`) || text.includes(`${line}"`)));
	assert.ok(sent.length > 0, 'the check hears what the page sends');
	assert.deepEqual(leaked, [], 'no command left the browser');
	const said = (await page.locator('.messages-pane .message').allInnerTexts()).filter(text => lines.some(line => text.includes(line)));
	assert.deepEqual(said, [], 'no command stands in the room');

	// On a phone the list stays on the screen.
	await page.setViewportSize({ width: 390, height: 844 });
	await field.waitFor();
	await typed('/appearance ');
	const box = await page.locator('.command-palette').boundingBox();
	assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0, `the list fits a phone: ${JSON.stringify(box)}`);
	assert.ok(await page.locator('.command-palette').evaluate(node => node.scrollWidth <= node.clientWidth), 'no sideways scrolling in the list');
	await page.screenshot({ path: `${scratch}/phone.png` });
	assert.deepEqual(errors, [], 'no browser exceptions');
	console.log(`PASS settings commands change the look, can be undone, are kept and are never sent; evidence ${scratch}`);
} finally {
	await browser?.close(); await vite?.close(); server.kill('SIGTERM');
	await new Promise(resolve => { if (server.exitCode !== null) resolve(); else { server.once('exit', resolve); setTimeout(resolve, 5000); } });
	log.end();
}
