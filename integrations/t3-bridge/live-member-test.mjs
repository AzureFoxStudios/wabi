// Two ordinary members, each with an AI and a computer of their own, the whole way in the real app:
// ask, approve, connect, the one line from the page, the limits on the page, and one order to a GPT session.
// WABI=<an EMPTY server with the built page in it> T3=http://127.0.0.1:3799 T3_BASE=<its --base-dir>
// PLAYWRIGHT=<folder with playwright> SHOTS=<folder for pictures> node live-member-test.mjs
// Nothing on this computer is touched: the line gets a home folder and a systemctl of its own.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { WABI, T3, T3_BASE, PLAYWRIGHT, SHOTS, CHROMIUM, MODEL = 'gpt-6.3-astra' } = process.env;
const { chromium } = createRequire(join(PLAYWRIGHT, 'x.js'))('playwright');
const box = mkdtempSync(join(tmpdir(), 'wabi-member-'));
process.env.WABI_T3_STATE = join(box, 'unused.json');
const { Door, signIn } = await import('../../frontend/static/computer/wabi-t3.mjs');
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const ok = (what) => console.log(`ok  ${what}`);
const until = async (test, what, seconds = 60) => { for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(500)) { const found = await test(); if (found) return found; } throw new Error(`waited for: ${what}`); };
async function call(path, token, body, headers = {}) {
	const response = await fetch(WABI + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body && JSON.stringify(body) });
	return { status: response.status, data: await response.json().catch(() => null) };
}
async function api(...args) { const { status, data } = await call(...args); assert(status < 300, `${args[0]}: ${status} ${JSON.stringify(data)}`); return data; }
const query = (address) => Object.fromEntries(new URL(address).searchParams);
assert.equal((await api('/api/setup/status')).setupRequired, true, 'use an empty server');
for (const file of ['connect', 'wabi-t3', 'dispatch']) assert.equal((await fetch(`${WABI}/computer/${file}.mjs`)).headers.get('cache-control'), 'no-cache', 'an update has to reach the next member');
const password = randomUUID();
const enter = async (username) => { const made = await api('/api/auth/register', null, { username, handle: username, password }); return { username, token: made.accessToken }; };
const owner = await enter('gardener');
const proof = async (who) => { const got = await api('/api/auth/stepup', who.token, { password }); return { 'X-Stepup-Token': got.stepupToken ?? got.token ?? got.stepup_token }; };
await api('/api/admin/policies/auth_policy', owner.token, { mode: 'open', allowGuest: false, allowRegister: true, emailVerifyRequired: false });
const joey = await enter('joey'), mia = await enter('mia');
for (const one of [owner, joey, mia]) await call('/api/server-center/reception/complete', one.token, {});
const forum = await api('/api/channels', owner.token, { name: 'orders', channel_type: 'forum' }, await proof(owner));
const room = forum.id ?? forum.channel_id ?? forum.channel?.id;
for (const one of [joey, mia]) await api(`/api/channels/${room}/join`, one.token, {});

const browser = await chromium.launch({ executablePath: CHROMIUM || undefined });
const picture = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false }); };
async function settings(who) {
	const page = await (await browser.newContext({ viewport: { width: 1360, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] })).newPage();
	page.on('pageerror', (error) => console.log('page error:', error.message));
	await page.goto(WABI, { waitUntil: 'domcontentloaded' });
	const field = page.locator('input[autocomplete="username"]').first();
	await field.waitFor({ timeout: 60_000 }).catch(async (error) => { await picture(page, 'sign-in'); throw error; });
	await field.fill(who.username); await page.locator('input[type="password"]').first().fill(password); await page.keyboard.press('Enter');
	const open = page.getByRole('button', { name: /^(Open )?settings$/i }).first();
	await open.waitFor({ timeout: 60_000 }).catch(async (error) => { await picture(page, 'shell'); throw error; });
	await open.click();
	await page.getByRole('tab', { name: 'My AI' }).click();
	await page.locator('.my-ai h3').first().waitFor();
	return page;
}

/** A computer of its own: home folder, "browser" and systemctl. */
function computer(name) {
	const home = join(box, name), bin = join(home, 'bin'); mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, 'xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${home}/pages'\n`); writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\necho "$@" >> '${home}/systemctl'\n`);
	for (const file of ['xdg-open', 'systemctl']) chmodSync(join(bin, file), 0o755);
	const { WABI_T3_STATE: _, XDG_CONFIG_HOME: __, XDG_DATA_HOME: ___, ...rest } = process.env;
	const env = { ...rest, HOME: home, PATH: `${bin}:${process.env.PATH}`, WABI_T3_URL: `${T3}/mcp`, T3CODE_HOME: T3_BASE };
	const pages = () => existsSync(join(home, 'pages')) ? readFileSync(join(home, 'pages'), 'utf8').trim().split('\n') : [];
	return { home, env, pages, start(line) {
		const run = spawn('bash', ['-c', line], { env, stdio: 'pipe' }); run.said = '';
		for (const out of [run.stdout, run.stderr]) out.on('data', (text) => { run.said += text; });
		run.over = new Promise((done) => run.on('exit', done));
		run.answer = async (question, text) => { await until(() => run.said.includes(question), `"${question}" in: ${run.said}`); run.stdin.write(`${text}\n`); };
		return run;
	} };
}
const allowWabi = async (address, who) => { const id = new URL(address).searchParams.get('resource').split('/').pop(); const { returnUrl } = await api(`/api/ai-connections/${id}/allow`, who.token, query(address), await proof(who)); await fetch(returnUrl); };
async function allowT3(address) {
	const made = JSON.parse(execFileSync('t3', ['auth', 'pairing', 'create', '--base-dir', T3_BASE, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).match(/\{[\s\S]*\}/)[0]);
	const response = await fetch(`${T3}/oauth/mcp/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ authorization: query(address), decision: { _tag: 'pairing-code', access: 'approval-required', code: made.credential ?? made.token ?? made.code } }) });
	const { redirectTo } = await response.json(); assert(redirectTo); await fetch(redirectTo);
}

const running = [];
try {
	const page = await settings(joey);
	const mine = page.locator('.my-ai');
	assert.equal(await mine.getByLabel('Its name').inputValue(), 'joey-claude');
	await mine.locator('form').getByRole('button', { name: 'ChatGPT' }).click(); assert.equal(await mine.getByLabel('Its name').inputValue(), 'joey-chatgpt');
	await mine.locator('form').getByRole('button', { name: 'Claude' }).click();
	assert.equal(await mine.getByRole('button', { name: 'Connect my computer' }).count(), 0, 'not before an approval');
	await picture(page, '1-ask');
	await mine.getByRole('button', { name: 'Send the request' }).click();
	await mine.getByRole('heading', { name: 'Waiting for the owner' }).waitFor();
	ok('Joey picks Claude and is offered the name joey-claude');
	const asks = async () => (await api('/api/bot/member-ai/requests', owner.token)).requests;
	await api('/api/bot/member-ai/approve', owner.token, { requestId: (await asks())[0].requestId }, await proof(owner));
	await mine.getByRole('button', { name: 'Check again' }).click();
	await mine.getByRole('heading', { name: 'My computer' }).waitFor();
	await page.locator('.ai').first().getByRole('button', { name: 'Show the address' }).click();
	const claudeAt = await page.locator('.ai').first().getByLabel('Address for Claude').inputValue();
	const claude = new Door('Claude', { ai: await signIn(claudeAt, (address) => allowWabi(address, joey)) }, 'ai');
	await mine.getByRole('button', { name: 'Connect my computer' }).click();
	const card = page.locator('.ai').nth(1);
	const line = await card.locator('.address input').inputValue();
	assert.match(line, /^node -e ".*" http\S+\/mcp\/\S+$/);
	await picture(page, '2-computer');
	assert.equal((await asks()).filter((row) => row.status === 'open').length, 0); ok('one approval is enough: the computer has its address at once');

	const laptop = computer('laptop');
	const setup = laptop.start(line);
	await until(() => laptop.pages().length === 1 || setup.exitCode !== null, 'the Wabi page'); assert(laptop.pages().length, setup.said);
	assert.notEqual((await call(`/api/ai-connections/${line.split('/').pop()}/allow`, mia.token, query(laptop.pages()[0]), await proof(mia))).status, 200); ok('another member cannot press Allow for it');
	await allowWabi(laptop.pages()[0], joey);
	await until(() => laptop.pages().length === 2, 'the T3 Code page'); await allowT3(laptop.pages()[1]);
	await until(() => setup.said.includes('Which model?') || setup.exitCode !== null, 'the model question or the end');
	if (setup.exitCode === null && setup.said.includes('Which model?')) setup.stdin.write(`${setup.said.match(new RegExp(`(\\d+)\\. .*${MODEL.replace(/^gpt-/, '').split('-')[0]}`, 'i'))?.[1] ?? 1}\n`);
	assert.equal(await setup.over, 0, setup.said);
	assert.match(readFileSync(join(laptop.home, 'systemctl'), 'utf8'), /enable wabi-t3\.service\n.*restart wabi-t3\.service/); ok('the one line signs in at both ends and starts with the computer');
	const unit = readFileSync(join(laptop.home, '.config/systemd/user/wabi-t3.service'), 'utf8').match(/ExecStart=(.*)/)[1];
	let program = laptop.start(`exec ${unit}`); running.push(program);
	await until(async () => (await api('/api/ai-connections/limits', joey.token)).providers.length, `the limits; the program said: ${program.said}`);
	const own = await claude.tool('read_usage_limits'); assert(own.computerConnected && own.providers.length);
	for (const other of [owner, mia]) assert.deepEqual((await api('/api/ai-connections/limits', other.token)).providers, []);
	await page.reload(); // As the member would come back to it.
	await page.locator('body').waitFor();
	ok(`Joey and his AI see ${own.providers.map((entry) => entry.provider).join(', ')} without naming any project; the owner and Mia see nothing`);

	// Mia, on another computer. Her AI has a name of its own and her own numbers.
	await api('/api/bot/member-ai/request', mia.token, { username: 'mia-claude' });
	await api('/api/bot/member-ai/approve', owner.token, { requestId: (await asks()).find((row) => row.status === 'open').requestId }, await proof(owner));
	const hers = await api('/api/bot/member-ai/computer', mia.token, { origin: new URL(WABI).origin });
	const herBridge = new Door('Wabi', { ai: await signIn(hers.url, (address) => allowWabi(address, mia)) }, 'ai');
	const told = await herBridge.tool('sync_computer', { report: { computerId: 'mia', projects: [], sessions: [], updates: [], limits: [{ provider: 'claudeAgent', checkedAtMillis: Date.now(), windows: [{ id: 'seven_day', windowMinutes: 10080, usedPercent: 99, resetsAtMillis: Date.now() + 9e8 }] }] } });
	assert.deepEqual(told.ais, []); // Not signed in yet, and Joey's is not told.
	assert.equal((await api('/api/ai-connections/limits', mia.token)).providers[0].windows[0].leftPercent, 1);
	assert.deepEqual((await api('/api/ai-connections/limits', joey.token)).providers.map((entry) => entry.provider), own.providers.map((entry) => entry.provider));
	ok('Joey and Mia are connected at the same time, each with an AI and numbers of their own');

	// ── One order ───────────────────────────────────────────────────────────
	const rows = (await api('/api/bot/member-ai/mine', joey.token)).requests;
	for (const row of rows) await api('/api/bot/member-ai/channel-access', joey.token, { botUserId: row.botUserId, channelId: room, allow: true });
	const state = JSON.parse(readFileSync(join(laptop.home, '.config/wabi-t3/state.json'), 'utf8'));
	const t3 = new Door('T3 Code', { t3: await signIn(`${T3}/mcp`, allowT3) }, 't3');
	const session = await t3.tool('t3_thread_launch', { projectId: state.project.id, title: 'Beans (GPT)', runtimeMode: 'approval-required', modelSelection: { instanceId: 'codex', model: MODEL } });
	const thread = await api(`/api/forum/${room}/threads`, joey.token, { title: 'Test the way', body: 'Please let GPT answer with one word. It must not change anything.' });
	const order = () => ({ operationId: randomUUID(), sessionId: session.threadId, instructions: 'Do not use any tools. Reply with exactly: ROUTE-OK', roomId: room, threadId: thread.thread_id, postId: thread.post_id ?? thread.thread_id });
	await assert.rejects(claude.tool('send_to_coding_session', order())); ok('before Joey names an AI, no order gets through');
	program.kill(); await program.over;
	const self = join(laptop.home, '.local/share/wabi-computer/wabi-t3.mjs');
	const choose = laptop.start(`node "${self}" dispatch`);
	await until(() => choose.said.includes('pass on your orders?'), choose.said); assert(!/mia/.test(choose.said) && /1\. @joey-claude/.test(choose.said), choose.said); choose.stdin.write('1\n');
	await choose.answer('Approved projects?', '1');
	await until(() => choose.said.includes('Model for new sessions?'), 'the models'); choose.stdin.write(`${choose.said.match(new RegExp(`(\\d+)\\. ${MODEL}$`, 'm'))[1]}\n`);
	assert.equal(await choose.over, 0, choose.said);
	program = laptop.start(`exec ${unit}`); running.push(program);
	await until(async () => (await claude.tool('list_coding_sessions')).sessions.some((one) => one.sessionId === session.threadId), 'the session in the list');
	const sent = order(); await claude.tool('send_to_coding_session', sent);
	const answer = await until(async () => (await api(`/api/forum/${room}/threads/${thread.thread_id}/posts`, joey.token)).posts.find((post) => post.body.includes(`Order ${sent.operationId.slice(0, 8)}, `) && !post.body.startsWith('**Started**')), `the outcome; the program said: ${program.said}`, 180);
	const blocked = /usage limit|nothing left/i.test(answer.body); if (!blocked) assert.match(answer.body, /ROUTE-OK/);
	ok(`the outcome is in Joey's thread, by ${answer.author_name ?? answer.username ?? answer.author_user_id}: ${answer.body.replaceAll('\n', ' ').slice(0, 160)}`);

	const last = await settings(joey);
	await last.getByRole('heading', { name: 'What is left of your AI subscriptions' }).scrollIntoViewIfNeeded(); await last.locator('meter').first().waitFor(); await picture(last, '3-limits');
	await last.setViewportSize({ width: 360, height: 780 }); await wait(500); await picture(last, '4-phone');
	ok('the page shows what is left');

	// ── The end ─────────────────────────────────────────────────────────────
	await api('/api/bot/member-ai/retire', owner.token, { botUserId: rows.find((row) => !row.computer).botUserId });
	await until(() => program.exitCode !== null, 'the program to stop', 60); assert.equal(program.exitCode, 78, program.said);
	ok('when the owner retires Joey’s last AI, his computer is signed out too');
	console.log(blocked ? 'PASSED, with GPT out of tokens: no answer of GPT was seen' : 'ALL PASSED');
} finally { for (const one of running) one.kill(); await browser.close(); rmSync(box, { recursive: true, force: true }); }
