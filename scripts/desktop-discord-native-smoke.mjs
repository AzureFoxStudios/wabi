#!/usr/bin/env node
// Discord's own page inside the real Linux app, on X11: it stands in Wabi's window, Wabi's menu is seen over it,
// what is typed there stays there, and closing it ends its program. Nobody signs in.
// Needs a display with a window manager, WebKitWebDriver, xdotool, xwininfo, a keyring, and a line to Discord and GitHub.
//
// Usage: dbus-run-session -- node scripts/desktop-discord-native-smoke.mjs /absolute/target/release/wabi-desktop
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

assert.ok(process.argv[2], 'Usage: dbus-run-session -- node scripts/desktop-discord-native-smoke.mjs /absolute/target/release/wabi-desktop');
const binary = resolve(process.argv[2]), port = 47921;
const home = mkdtempSync(join(tmpdir(), 'wabi-native-discord-'));
for (const name of ['data', 'config', 'cache']) mkdirSync(join(home, name));
const driver = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], {
	env: { ...process.env, GDK_BACKEND: 'x11', XDG_DATA_HOME: join(home, 'data'), XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'), TAURI_WEBVIEW_AUTOMATION: 'true', WABI_SKIP_VIEWER_TEST: '1' },
	stdio: 'ignore'
});
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let session;
async function ask(method, path, body) {
	const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
	const { value } = await response.json();
	if (!response.ok || value?.error) throw new Error(`${method} ${path}: ${JSON.stringify(value)}`);
	return value;
}
const run = (script, ...args) => ask('POST', `/session/${session}/execute/sync`, { script, args });
async function invoke(command) {
	const { ok, no } = await ask('POST', `/session/${session}/execute/async`, { script: 'const done=arguments[1];window.__TAURI_INTERNALS__.invoke(arguments[0]).then(ok=>done({ok}),no=>done({no:String(no)}))', args: [command] });
	if (no) throw new Error(`${command}: ${no}`);
	return ok;
}
async function until(check, what, ms = 60_000) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
		const found = await check().catch(() => null);
		if (found) return found;
	}
	throw new Error(`waited too long: ${what}`);
}
const press = (words) => until(() => run('const b=[...document.querySelectorAll("button")].find((b)=>b.textContent.trim()===arguments[0]&&!b.disabled);b?.click();return Boolean(b)', words), words);
const tool = (name, ...args) => execFileSync(name, args.map(String)).toString().trim();
/** Programs of this check's own Chromium, and no others. */
const helpers = () => readdirSync('/proc').filter((id) => /^\d+$/.test(id)).filter((id) => { try { return readlinkSync(`/proc/${id}/exe`).startsWith(home); } catch { return false; } });

let failed = false;
try {
	await until(async () => (await ask('GET', '/status')).ready, 'the driver');
	({ sessionId: session } = await ask('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'wry', 'webkitgtk:browserOptions': { binary }, timeouts: { implicit: 0, pageLoad: 60_000, script: 80_000 } } } }));
	await until(() => run('return Boolean(document.querySelector(".desktop-communities h1"))&&!document.getElementById("wabi-boot-shell")'), 'the first page');
	await run('document.querySelector(".choice").click()');
	await until(() => run('return Boolean(document.querySelector("#owner-name"))'), 'the form');
	await run('for(const [id,value] of Object.entries(arguments[0])){const i=document.getElementById(id);i.value=value;i.dispatchEvent(new Event("input",{bubbles:true}))}', { 'community-name': 'Check place', 'owner-name': 'check_owner', 'owner-password': 'Disposable-Discord-2027!' });
	await press('Make it');
	await press('I know, get on with it');
	await until(() => run('return Boolean(document.querySelector(".composer__input")&&document.querySelector(".rail-apart button"))'), 'the room and the tile');

	assert.equal(await invoke('discord_engine'), 'chromium', 'this check is about Chromium: X11, and user namespaces allowed');
	assert.deepEqual(helpers(), [], 'nothing of Discord runs before somebody presses it');
	await run('document.querySelector(".rail-apart button").click()');
	await until(async () => (await invoke('discord_news')).ready, 'Discord is up, Chromium fetched', 300_000);
	assert.ok(helpers().length, 'Chromium is the one that was fetched');
	const wabi = tool('xdotool', 'search', '--name', 'Wabi').split('\n').at(-1);
	await sleep(6000);
	// The first lines are about Wabi's own window; a window inside it stands further in.
	const inside = tool('xwininfo', '-id', wabi, '-tree');
	assert.match(inside, /^\s+0x\w+ "[^"\n]*Discord/m, `its window is inside Wabi’s: ${inside}`);

	const place = await run('return document.querySelector(".discord-stage").getBoundingClientRect().toJSON()');
	const { X, Y } = Object.fromEntries(tool('xdotool', 'getwindowgeometry', '--shell', wabi).split('\n').map((line) => line.split('=')));
	tool('xdotool', 'mousemove', Number(X) + Math.round(place.left + place.width / 2), Number(Y) + Math.round(place.top + 60));
	tool('xdotool', 'click', 1);
	tool('xdotool', 'type', 'nobody at all');
	await run('document.querySelector(".rail-apart button").click()');
	await until(() => run('return !document.querySelector(".discord-stage")'), 'Wabi is back');
	assert.ok(!(await run('const c=document.querySelector(".composer__input");return c.value??c.textContent')).includes('nobody'), 'Wabi got none of what was typed at Discord');
	assert.ok((await invoke('discord_news')).running, 'it goes on behind');

	await invoke('discord_close');
	await until(async () => helpers().length === 0, 'its program is gone', 10_000);
	console.log('ok: Discord stands in Wabi’s window, keeps its keys to itself, and is gone when it is closed');
} catch (error) {
	failed = true;
	console.error(error);
} finally {
	if (session) await ask('DELETE', `/session/${session}`).catch(() => {});
	driver.kill();
	await until(async () => helpers().length === 0, 'everything has ended', 10_000).catch(() => {});
	await sleep(1000);
	rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(failed ? 1 : 0);
