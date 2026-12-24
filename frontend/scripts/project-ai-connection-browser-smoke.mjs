// Connects an AI to a Project the way people do: the real app in a real browser, a real
// (disposable) server and, when WABI_E2E_CODEX names the Codex command, Codex itself.
//
//   WABI_E2E_CODEX=codex node scripts/project-ai-connection-browser-smoke.mjs
//
// It starts an empty server of its own (disposable-server.mjs). WABI_E2E_URL names another one, which
// must be empty too: this makes its owner account. Never point it at a server in use.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-ai-shots-`);
const home = await mkdtemp(`${tmpdir()}/wabi-ai-codex-`);
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function api(path, token, body, method = body ? 'POST' : 'GET') {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
assert.equal((await api('/api/setup/status')).setupRequired, true, 'this server already has an owner; use an empty one');
const password = randomUUID();
const owner = await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password });
const member = await api('/api/auth/register', null, { username: 'helper', handle: 'helper', password });
const made = await api('/api/channels', owner.accessToken, { name: 'Garden club', channel_type: 'planning' });
const channel = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
assert(channel, JSON.stringify(made));
await api(`/api/channels/${channel}/join`, member.accessToken, {});

// A new account lands on Welcome, which can open just after the channel list does.
async function openAssistant(page) {
	const assistant = page.locator('.project-tabs').getByRole('button', { name: 'Connect AI' });
	for (let tries = 0; tries < 5 && !(await assistant.isVisible()); tries++) {
		await page.getByText('Garden club', { exact: true }).first().click();
		await assistant.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await assistant.click();
}
const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
let codex;
try {
	const errors = [];
	const open = async (viewport) => {
		const context = await browser.newContext({ viewport, permissions: ['clipboard-read', 'clipboard-write'] });
		const page = await context.newPage();
		page.setDefaultTimeout(15000);
		page.on('pageerror', (error) => errors.push(error.message));
		return page;
	};
	const page = await open({ width: 1200, height: 950 });
	try {
		await page.goto(base);
		await page.locator('input[autocomplete="username"]').first().fill('gardener');
		await page.locator('input[type="password"]').first().fill(password);
		await page.keyboard.press('Enter');
		await waitForAppShell(page);
		await openAssistant(page);
		await page.getByRole('heading', { name: 'Connect an AI' }).waitFor();
		assert.equal(await page.locator('.ai-connection input').count(), 1, 'one field: the password');
		await page.locator('.ai-connection').screenshot({ path: `${shots}/1-create.png` });
		await page.getByLabel('Your Wabi password').fill('not it');
		await page.getByRole('button', { name: 'Create invite' }).click();
		await page.getByRole('alert').filter({ hasText: 'was not accepted' }).waitFor();
		await page.getByLabel('Your Wabi password').fill(password);
		await page.getByRole('button', { name: 'Create invite' }).click();
		await page.getByRole('button', { name: 'Copy invite' }).click();
		await page.getByRole('button', { name: 'Copied' }).waitFor();
		await page.locator('.ai-connection').screenshot({ path: `${shots}/2-invite.png` });
	} catch (error) { await page.screenshot({ path: `${shots}/failed-owner.png` }); throw error; }
	const invite = await page.evaluate(() => navigator.clipboard.readText());
	const [, name, url] = invite.match(/codex mcp add (\S+) --url (\S+)/) ?? [];
	assert.equal(name, 'wabi-garden-club');
	assert(url.startsWith(`${base}/mcp/`) && !invite.includes('wbt_'), invite);
	ok('the owner types one password and copies an invite with no secret in it');

	// The invited person: another browser, signed out, on a phone-sized screen.
	const guest = await open({ width: 390, height: 844 });
	let start, finish;
	if (process.env.WABI_E2E_CODEX) {
		// Codex would otherwise keep the sign-in in this person's own keyring.
		await writeFile(`${home}/config.toml`, 'mcp_oauth_credentials_store = "file"\n');
		const env = { ...process.env, CODEX_HOME: home, BROWSER: '/bin/true' };
		delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
		codex = spawn(process.env.WABI_E2E_CODEX, ['mcp', 'add', name, '--url', url], { env, stdio: ['ignore', 'pipe', 'pipe'] });
		let said = '';
		const exit = new Promise((resolve) => codex.on('close', resolve));
		start = await new Promise((resolve, reject) => {
			const read = (chunk) => { said += chunk; const found = said.match(/https?:\/\/\S+\/connect-ai\/\S+/); if (found) resolve(found[0]); };
			codex.stdout.on('data', read); codex.stderr.on('data', read);
			exit.then(() => reject(new Error(`Codex stopped: ${said}`)));
			setTimeout(() => reject(new Error(`Codex gave no address: ${said}`)), 20000).unref();
		});
		finish = async () => { assert.equal(await exit, 0, said); assert.match(said, /success/i); assert((await readFile(`${home}/.credentials.json`, 'utf8')).includes(name)); ok('Codex itself reports a successful sign-in'); };
	} else {
		const back = 'http://127.0.0.1:45999/callback', verifier = randomUUID() + randomUUID();
		const { client_id } = await api(new URL(url).pathname + '/register', null, { client_name: 'Test', redirect_uris: [back] });
		start = `${base}/connect-ai/${url.split('/').pop()}?${new URLSearchParams({ client_id, redirect_uri: back, response_type: 'code', state: 'x', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })}`;
		await guest.route(`${back}*`, (route) => route.fulfill({ body: 'back' }));
		finish = async () => { await guest.waitForURL(/45999\/callback\?code=/); ok('the browser returns to the app with a code'); };
	}
	try {
		await guest.goto(start);
		await guest.getByRole('heading', { name: 'Sign in to Wabi' }).waitFor();
		await guest.screenshot({ path: `${shots}/3-sign-in.png` });
		await guest.locator('#ai-name').fill('helper');
		await guest.locator('#ai-password').fill(password);
		await guest.getByRole('button', { name: 'Sign in' }).click();
		await guest.getByRole('heading', { name: 'Connect Codex to Garden club?' }).waitFor();
		assert.equal(await guest.getByText(/only if you started this just now on this computer/).count(), 1);
		assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
		await guest.screenshot({ path: `${shots}/4-allow.png` });
		await guest.getByRole('button', { name: 'Allow', exact: true }).click();
		await finish();
	} catch (error) { await guest.screenshot({ path: `${shots}/failed-allow.png` }); throw error; }
	ok('a signed-out member signs in, sees who gets access and presses Allow');

	if (process.env.WABI_E2E_CODEX) {
		await page.reload();
		await openAssistant(page);
		await page.getByText('Connected by: helper').waitFor();
		await page.locator('.ai-connection').screenshot({ path: `${shots}/5-connected.png` });
		ok('the owner sees who connected');
	}
	// Someone already signed in goes straight to Allow, and can pick another account.
	const back = 'http://127.0.0.1:45998/callback';
	const { client_id } = await api(new URL(url).pathname + '/register', null, { client_name: 'Test', redirect_uris: [back] });
	const tab = await open({ width: 1200, height: 800 });
	await tab.goto(base);
	await tab.locator('input[autocomplete="username"]').first().fill('gardener');
	await tab.locator('input[type="password"]').first().fill(password);
	await tab.keyboard.press('Enter');
	await tab.getByText('Garden club', { exact: true }).first().waitFor();
	await tab.route(`${back}*`, (route) => route.fulfill({ body: 'back' }));
	await tab.goto(`${base}/connect-ai/${url.split('/').pop()}?${new URLSearchParams({ client_id, redirect_uri: back, response_type: 'code', state: 'x', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' })}`);
	await tab.getByText('Signed in as gardener.').waitFor();
	ok('someone already signed in goes straight to Allow');
	await tab.getByRole('button', { name: 'Use another account' }).click();
	await tab.locator('#ai-name').fill('helper');
	await tab.locator('#ai-password').fill(password);
	await tab.getByRole('button', { name: 'Sign in' }).click();
	await tab.getByText('Signed in as helper.').waitFor();
	await tab.getByRole('button', { name: 'Allow', exact: true }).click();
	await tab.waitForURL(/45998\/callback\?code=/);
	await tab.goto(base);
	await tab.getByText('@gardener').first().waitFor().catch(async (error) => { await tab.screenshot({ path: `${shots}/failed-tab.png` }); throw error; });
	ok('allowing with another account leaves the app signed in as before');

	await page.getByRole('button', { name: 'Remove', exact: true }).click();
	await page.getByRole('button', { name: 'Remove Codex for everyone' }).click();
	await page.getByRole('button', { name: 'Create invite' }).waitFor();
	assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 404);
	ok('removing it ends access');
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ passed, shots }));
} finally {
	codex?.kill();
	await browser.close();
	await server.stop();
	await rm(home, { recursive: true, force: true });
}
