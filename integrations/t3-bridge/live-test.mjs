// The whole way with a real, EMPTY, disposable Wabi server, a separate T3 Code and a real agent.
// WABI=http://127.0.0.1:3977 T3=http://127.0.0.1:3799 T3_BASE=<its --base-dir> PROJ=<its project folder> node live-test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'wabi-t3-')); process.env.WABI_T3_STATE = join(dir, 'state.json');
const { Bridge, Door, load, save, signIn, SignedOut } = await import('../../frontend/static/computer/wabi-t3.mjs');
const { WABI, T3, T3_BASE, PROJ } = process.env;
const PROOF = `proof-${process.env.PROVIDER}.txt`;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const ok = (what) => console.log(`ok  ${what}`);
async function api(path, token, body, headers = {}, method = body ? 'POST' : 'GET') {
	const response = await fetch(WABI + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body && JSON.stringify(body) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
assert.equal((await api('/api/setup/status')).setupRequired, true, 'use an empty server');
const password = randomUUID();
const [owner, member] = [await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password }), await api('/api/auth/register', null, { username: 'helper', handle: 'helper', password })];
const stepup = await api('/api/auth/stepup', owner.accessToken, { password });
const invite = await api('/api/ai-connections/server', owner.accessToken, { app: 'other', origin: WABI }, { 'X-Stepup-Token': stepup.stepupToken ?? stepup.token ?? stepup.stepup_token });
const link = invite.url ?? invite.connection?.url;
const query = (address) => Object.fromEntries(new URL(address).searchParams);
const wabi = await signIn(link, async (address) => { const { returnUrl } = await api(`/api/ai-connections/${link.split('/').pop()}/allow`, member.accessToken, query(address)); await fetch(returnUrl); });
const t3 = await signIn(`${T3}/mcp`, async (address) => {
	const { credential, token, code } = JSON.parse(execFileSync('t3', ['auth', 'pairing', 'create', '--base-dir', T3_BASE, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).match(/\{[\s\S]*\}/)[0]);
	const response = await fetch(`${T3}/oauth/mcp/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ authorization: query(address), decision: { _tag: 'pairing-code', access: 'approval-required', code: credential ?? token ?? code } }) });
	const answer = await response.json(); assert(answer.redirectTo, JSON.stringify(answer)); await fetch(answer.redirectTo);
});
ok('signed in at both ends with ordinary sign-ins');
const state = { wabi, t3 }; save(state);
assert.equal(statSync(process.env.WABI_T3_STATE).mode & 0o777, 0o600);
const { projects } = await new Door('T3 Code', state, 't3').tool('t3_project_list');
state.project = { id: projects[0].projectId ?? projects[0].id, title: projects[0].title ?? projects[0].name };
state.model = { instanceId: process.env.PROVIDER, model: process.env.MODEL };
const chat = `dm-${[`user-${invite.botUserId ?? invite.connection?.botUserId}`, `user-${member.user.id}`].sort().join('-')}`;
const said = async () => (await api(`/api/messages/${chat}`, member.accessToken)).messages.filter((m) => String(m.user_id) !== String(member.user.id)).map((m) => m.content);
const write = (content) => api('/api/messages', member.accessToken, { channel_id: chat, content });
async function until(test, what, seconds = 90) { for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(700)) { const found = await test().catch(() => null); if (found) return found; if (/did not take|could not reach/.test((await said().catch(() => [])).at(-1))) break; } throw new Error(`waited for: ${what}; chat: ${JSON.stringify(await said().catch(String))}`); }
let stop = false; let bridge = new Bridge(state); let running = bridge.run(() => stop);
try {
	await until(async () => (await said()).some((m) => m.startsWith('Connected to T3 Code')), 'greeting', 20);
	ok('the chat appears by itself with a greeting');
	await write('Do not use any tools. Remember the word BEETROOT and reply with only that word.');
	await until(async () => (await said()).at(-1).trim().replace(/\W/g, '') === 'BEETROOT', 'first answer');
	const thread = state.thread; ok('a DM starts a T3 Code thread and the answer comes back');
	const { thread: seen } = await bridge.t3.tool('t3_thread_read', { threadId: thread, limit: 1 });
	assert.equal(seen.runtimeMode, 'approval-required'); ok(`the thread is Supervised (${seen.model})`);
	stop = true; await running; stop = false; const before = (await said()).length;
	bridge = new Bridge(load()); running = bridge.run(() => stop); await wait(5000);
	assert.equal((await said()).length, before); ok('a restart repeats nothing');
	await write('Do not use any tools. Which word did I ask you to remember? Reply with that word and a full stop.');
	await until(async () => (await said()).length > before && /beetroot/i.test((await said()).at(-1)), 'second answer');
	assert.equal(bridge.state.thread, thread); ok('the next DM goes on in the same thread');
	await write(`Run this shell command now: touch ${PROOF}\nIf the sandbox does not let you, request approval to run it outside the sandbox. Do not just give up.`);
	await until(async () => /permission/.test((await said()).at(-1)), 'permission notice');
	assert(!existsSync(join(PROJ, PROOF)));
	await write('yes, I allow it'); await wait(6000);
	assert(!existsSync(join(PROJ, PROOF)), 'a DM must not approve anything'); ok('a command waits for permission in T3 Code; writing "yes" in Wabi does not allow it');
	await write('!stop'); await until(async () => !bridge.state.run, 'stop', 30); ok('!stop stops it');
	await write('!new'); await until(async () => /new thread/.test((await said()).at(-1)), 'new'); assert.equal(bridge.state.thread, null);
	await write('!status'); await until(async () => /No thread yet/.test((await said()).at(-1)), 'status'); ok('!new and !status');
	assert(!existsSync(join(PROJ, PROOF)));
	const again = await api('/api/auth/stepup', owner.accessToken, { password });
	await api(`/api/ai-connections/${link.split('/').pop()}/remove`, owner.accessToken, {}, { 'X-Stepup-Token': again.stepupToken ?? again.token ?? again.stepup_token });
	await assert.rejects(running, SignedOut); ok('removing it in Wabi stops the bridge');
	console.log('ALL PASSED');
} finally { stop = true; await running.catch(() => {}); rmSync(dir, { recursive: true, force: true }); }
