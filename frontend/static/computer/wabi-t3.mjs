#!/usr/bin/env node
// Wabi private chat <-> T3 Code thread. Runs on your computer; needs nothing in Wabi or T3 Code.
// It is an ordinary outside agent to both: one sign-in at Wabi, one at T3 Code.
// Wabi serves this file (Settings > My AI > My computer). Docs: docs/features/AI_CONNECTIONS.md
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { chooseDispatch, Desk, effortNow, effortOf, limitsText, noOrders, readLimits, setEffort, webLink, withEffort } from './dispatch.mjs';

const FILE = process.env.WABI_T3_STATE || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'wabi-t3', 'state.json');
const UNIT = 'wabi-t3.service';
const SELF = fileURLToPath(import.meta.url);
/** How this file is started again: nothing is put on the PATH. */
export const RUN = `node "${SELF}"`;
const PART = 3500; // Wabi takes 4000 characters a message.
const PARTS = 3; // Wabi takes 6 messages an hour without an answer.
const ENDED = new Set(['completed', 'failed', 'cancelled', 'canceled', 'interrupted', 'stopped', 'rolled_back', 'idle']);
const HELP = 'Write here and it goes to T3 Code; the answer comes back here.\n!new — start a fresh thread (you can put the first message behind it)\n!stop — stop what is running\n!status — what is going on\n!effort low, medium or high — how hard it thinks, from the next message on\n!limits — how much of each AI is left\nPermission requests are answered in T3 Code only.';
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const log = (...words) => console.log(new Date().toISOString(), ...words);

export class SignedOut extends Error {}

// ── State ───────────────────────────────────────────────────────────────────
export function load() { return existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {}; }
export function save(state) {
	mkdirSync(dirname(FILE), { recursive: true, mode: 0o700 });
	writeFileSync(`${FILE}.new`, JSON.stringify(state, null, 1), { mode: 0o600 });
	chmodSync(`${FILE}.new`, 0o600);
	renameSync(`${FILE}.new`, FILE);
}

// ── Sign-in, the same at both ends (OAuth with PKCE) ────────────────────────
async function json(url, init = {}) {
	const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000), ...init });
	if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
	return response.json();
}

export async function signIn(url, show) {
	const closed = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20_000) });
	const about = closed.headers.get('www-authenticate')?.match(/resource_metadata="([^"]+)"/)?.[1];
	if (closed.status !== 401 || !about) throw new Error(`${url} offers no sign-in (answer ${closed.status}). Is the link complete?`);
	const home = new URL(url).origin;
	const own = (address) => { if (new URL(address).origin !== home) throw new Error(`${home} sends the sign-in to another site; stopped.`); return address; };
	const resource = await json(own(about));
	const issuer = new URL(own(resource.authorization_servers[0]));
	const server = await json(`${home}/.well-known/oauth-authorization-server${issuer.pathname === '/' ? '' : issuer.pathname}`);
	const state = randomBytes(24).toString('base64url');
	const verifier = randomBytes(48).toString('base64url');
	let settle, fail;
	const answer = new Promise((done, no) => { settle = done; fail = no; });
	const door = createServer((request, response) => {
		const back = new URL(request.url, 'http://127.0.0.1');
		if (back.pathname !== '/callback' || back.searchParams.get('state') !== state) { response.writeHead(404).end(); return; }
		const ok = back.searchParams.has('code');
		response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }).end(ok ? 'Connected. You can close this page.' : 'Not connected. You can close this page.');
		if (ok) settle(back.searchParams.get('code')); else fail(new Error('You did not allow it.'));
	});
	await new Promise((done, no) => door.once('error', no).listen(0, '127.0.0.1', done));
	const back = `http://127.0.0.1:${door.address().port}/callback`;
	const timer = setTimeout(() => fail(new Error('Nobody answered the page in 10 minutes.')), 600_000);
	try {
		const { client_id } = await json(own(server.registration_endpoint), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Wabi T3 bridge', redirect_uris: [back], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
		show(`${own(server.authorization_endpoint)}?${new URLSearchParams({ client_id, redirect_uri: back, response_type: 'code', state, resource: resource.resource, scope: resource.scopes_supported.join(' '), code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' })}`);
		const code = await answer;
		const tokens = await json(own(server.token_endpoint), { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id, redirect_uri: back, code, code_verifier: verifier, resource: resource.resource }) });
		return { url, client: client_id, tokenUrl: server.token_endpoint, access: tokens.access_token, refresh: tokens.refresh_token ?? null, until: Date.now() + (tokens.expires_in ?? 3600) * 1000 };
	} finally { clearTimeout(timer); door.close(); door.closeAllConnections(); }
}

export class Door {
	constructor(name, state, side) { this.name = name; this.state = state; this.side = side; }
	get at() { return this.state[this.side]; }
	async refresh() {
		if (!this.at.refresh) throw new SignedOut(`The sign-in at ${this.name} has ended. Run: ${RUN} setup`);
		const response = await fetch(this.at.tokenUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000), body: new URLSearchParams({ grant_type: 'refresh_token', client_id: this.at.client, refresh_token: this.at.refresh }) });
		if (response.status === 400 || response.status === 401) throw new SignedOut(`The sign-in at ${this.name} has ended. Run: ${RUN} setup`);
		if (!response.ok) throw new Error(`${this.name} answered ${response.status}`);
		const tokens = await response.json();
		Object.assign(this.at, { access: tokens.access_token, refresh: tokens.refresh_token ?? this.at.refresh, until: Date.now() + (tokens.expires_in ?? 3600) * 1000 });
		save(this.state);
	}
	async rpc(method, params, again = true) {
		if (this.at.refresh && this.at.until < Date.now() + 60_000) await this.refresh();
		const response = await fetch(this.at.url, {
			method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
			headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${this.at.access}`, 'MCP-Protocol-Version': '2025-06-18', ...(this.session ? { 'Mcp-Session-Id': this.session } : {}) },
			body: JSON.stringify({ jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: randomUUID() }), method, params }),
		});
		if (response.status === 401) {
			if (!again) throw new SignedOut(`The sign-in at ${this.name} has ended. Run: ${RUN} setup`);
			await this.refresh();
			return this.rpc(method, params, false);
		}
		if (response.status === 404 && this.session) { this.session = null; this.open = false; throw new Error(`${this.name} was restarted`); }
		if (response.status === 404) throw new SignedOut(`The connection at ${this.name} was removed. Run: ${RUN} setup`);
		if (!response.ok) throw new Error(`${this.name} answered ${response.status}`);
		this.session = response.headers.get('mcp-session-id') ?? this.session;
		const text = await response.text();
		if (!text.trim()) return null;
		const answers = response.headers.get('content-type')?.includes('event-stream')
			? text.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).join('\n')).filter((data) => data.trim()).map((data) => JSON.parse(data)).filter((data) => 'result' in data || 'error' in data)
			: [JSON.parse(text)];
		const answer = answers.at(-1);
		if (answer?.error) throw new Error(`${this.name}: ${answer.error.message}`);
		return answer?.result;
	}
	async tool(name, args = {}) {
		if (!this.open) {
			await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wabi-t3-bridge', version: '0.1.0' } });
			await this.rpc('notifications/initialized', {});
			this.open = true;
		}
		const result = await this.rpc('tools/call', { name, arguments: args });
		const text = result.content?.filter((part) => part.type === 'text').map((part) => part.text).join('\n') ?? '';
		if (result.isError) {
			let why = text;
			try { why = JSON.parse(text).message ?? text; } catch { /* plain words */ }
			throw Object.assign(new Error(why || `${name} was refused`), { refused: true });
		}
		return result.structuredContent ?? JSON.parse(text);
	}
}

// ── The bridge ──────────────────────────────────────────────────────────────
export function split(text) {
	const parts = [];
	let rest = text.trim();
	while (rest.length > PART && parts.length < PARTS - 1) {
		const cut = Math.max(rest.lastIndexOf('\n', PART), rest.lastIndexOf(' ', PART));
		let at = cut > PART / 2 ? cut : PART;
		if (/[\uD800-\uDBFF]/.test(rest[at - 1])) at -= 1;
		parts.push(rest.slice(0, at)); rest = rest.slice(at).trim();
	}
	if (rest.length > PART) rest = `${rest.slice(0, PART - 60).replace(/[\uD800-\uDBFF]$/, '')}\n… The rest is in T3 Code.`;
	if (rest) parts.push(rest);
	return parts;
}

export class Bridge {
	constructor(state, wabi = new Door('Wabi', state, 'wabi'), t3 = new Door('T3 Code', state, 't3')) {
		Object.assign(this, { state, wabi, t3 });
		state.outbox ??= [];
		// Limits are reported from the start. Orders need `dispatch`: until then no AI may give one.
		state.dispatch ??= noOrders();
		this.desk = new Desk({ state, wabi, t3, save, log, SignedOut, say: (text) => this.say(text) });
	}
	say(text) { this.state.outbox.push(...split(text)); save(this.state); }

	// A message that may or may not have arrived is looked up before it is sent again.
	async deliver() {
		const { state } = this;
		while (state.outbox.length && !(this.quietUntil > Date.now())) {
			const text = state.outbox[0];
			if (state.unsure) {
				const { items } = await this.wabi.tool('read_my_private_chat', { limit: 10 });
				const theirs = items.findIndex((item) => !item.fromYou);
				if (items.slice(0, theirs < 0 ? undefined : theirs).some((item) => item.fromYou && item.text === text)) { state.outbox.shift(); state.unsure = false; save(state); continue; }
			}
			state.unsure = true; save(state);
			try { await this.wabi.tool('message_my_person', { text }); } catch (error) {
				if (!error.refused) throw error;
				state.unsure = false; save(state);
				log('Wabi did not take a message:', error.message);
				this.quietUntil = Date.now() + 5 * 60_000;
				return;
			}
			state.outbox.shift(); state.unsure = false; save(state);
		}
	}

	async whole(item, offset) {
		let { text, nextTextOffset } = item;
		while (nextTextOffset != null) {
			const { items: [more] } = await this.wabi.tool('read_my_private_chat', { offset, limit: 1, textOffset: nextTextOffset });
			if (more?.messageId !== item.messageId) throw new Error('The chat moved while a long message was read');
			text += more.text; nextTextOffset = more.nextTextOffset;
		}
		return text;
	}

	async listen() {
		const { state } = this;
		const { items } = await this.wabi.tool('read_my_private_chat', { limit: 30 });
		if (!state.started) { state.started = true; state.seen = items.map((item) => item.messageId); return this.say(`Connected to T3 Code, project ${state.project.title}.\n${HELP}`); }
		const seen = new Set(state.seen);
		const fresh = [];
		for (const [offset, item] of items.entries()) {
			if (seen.has(item.messageId)) break;
			if (!item.fromYou) fresh.unshift({ id: item.messageId, text: item.text == null ? '' : await this.whole(item, offset), files: item.files?.length > 0 });
		}
		if (!fresh.length) return;
		this.quietUntil = 0;
		this.busyUntil = Date.now() + 5 * 60_000;
		for (const { id, text, files } of fresh) {
			// Written down first: after a crash a message is lost and not carried out twice.
			state.seen = [...state.seen, id].slice(-200); save(state);
			if (files) this.say('I can pass on text only, so the file did not go to T3 Code.');
			try { await this.take(text.trim()); } catch (error) {
				if (error instanceof SignedOut) throw error;
				log('T3 Code did not take a message:', error.message);
				this.say(error.refused ? `T3 Code did not take that: ${error.message.slice(0, 600)}` : 'I could not reach T3 Code, so I do not know if that arrived. Please check that T3 Code is open on your computer, then send it again.');
			}
		}
	}

	async take(text) {
		const { state } = this;
		const [, command, rest = ''] = text.match(/^!(new|stop|status|limits|effort|help)\b\s*([\s\S]*)$/i) ?? [];
		switch (command?.toLowerCase()) {
			case 'help': return this.say(HELP);
			case 'limits': return this.say(limitsText(readLimits()));
			case 'stop':
				if (!state.run) return this.say('Nothing is running.');
				await this.t3.tool('t3_thread_interrupt', { threadId: state.thread });
				return;
			case 'status': {
				const { level } = await this.effortIfKnown();
				if (!state.thread) return this.say(`Project: ${state.project.title}. No thread yet; your next message starts one.${level ? `\nEffort: ${level}` : ''}`);
				const { thread } = await this.t3.tool('t3_thread_read', { threadId: state.thread, limit: 1 });
				return this.say(`Project: ${state.project.title}\nThread: [${thread.title.replace(/[[\]\\\n]/g, ' ')}](${webLink(thread.link, thread.threadId)})\nNow: ${thread.pendingRequestCount ? 'waiting for you in T3 Code' : thread.status}\nModel: ${thread.model}${level ? `\nEffort: ${level}` : ''}`);
			}
			case 'effort': {
				const { option, level } = await this.effort();
				if (!option) return this.say('This model has no effort to set.');
				const wanted = rest.trim().toLowerCase();
				if (!option.values.includes(wanted)) return this.say(`Effort is ${level ?? 'unknown'}. To change it, write !effort and one of: ${option.values.join(', ')}.`);
				if (state.thread) await setEffort(this.t3, state.thread, wanted);
				state.effort = wanted; save(state);
				return this.say(`Effort is ${wanted} from your next message on, also in new threads.${state.run ? ' What runs now is not changed.' : ''}`);
			}
			case 'new':
				if (state.run) return this.say('The thread is still working. Send !stop first, or wait.');
				Object.assign(state, { thread: null, asked: null }); save(state);
				if (!rest) return this.say('Your next message starts a new thread.');
				text = rest;
		}
		if (!text) return;
		if (state.thread && await this.answer(text)) return;
		if (state.thread) {
			const { items } = await this.t3.tool('t3_thread_read', { threadId: state.thread, limit: 1 });
			const sent = await this.t3.tool('t3_thread_send', { threadId: state.thread, message: text, mode: 'auto' });
			if (state.run !== sent.runId) Object.assign(state, { run: sent.runId, after: state.run ? state.after : items[0]?.position ?? -1 });
		} else {
			const picked = state.effort ? await this.effortIfKnown() : {};
			const modelSelection = picked.option?.values.includes(state.effort) ? withEffort(picked.selection, picked.option, state.effort) : state.model;
			const made = await this.t3.tool('t3_thread_launch', { projectId: state.project.id, title: text.split('\n')[0].slice(0, 80), generateTitle: true, runtimeMode: 'approval-required', message: text, ...(modelSelection ? { modelSelection } : {}) });
			Object.assign(state, { thread: made.threadId, run: made.runId, after: -1 }); save(state);
			// Where this work can be found again. It has started, with or without this line.
			const about = await this.t3.tool('t3_thread_read', { threadId: made.threadId, limit: 1 }).catch(() => null);
			if (about?.thread?.link) this.say(`New thread: ${webLink(about.thread.link, made.threadId)}`);
		}
		state.asked = null; save(state);
	}

	/** As `effort`, for where it is a side matter: a T3 Code that refuses to tell stops nothing. */
	async effortIfKnown() {
		try { return await this.effort(); } catch (error) { if (error.refused) return {}; throw error; }
	}
	/** The effort of the thread, or of the next one: { selection, option, level }. */
	async effort() {
		const { state } = this;
		const selection = state.thread ? (await this.t3.tool('t3_thread_configure', { threadId: state.thread })).modelSelection
			: state.model ?? (await this.t3.tool('t3_project_list')).projects.find((project) => (project.projectId ?? project.id) === state.project.id)?.defaultModelSelection;
		if (!selection) return {};
		const option = await effortOf(this.t3, selection);
		const wanted = !state.thread && option?.values.includes(state.effort) ? state.effort : null;
		return { selection, option, level: wanted ?? effortNow(selection, option) };
	}

	// A question of the agent, when this text can answer it. Never a permission request: T3 Code has no tool for that.
	async answer(text) {
		const threadId = this.state.thread;
		const { requestIds } = await this.t3.tool('t3_pending_request', { action: 'list', threadId });
		if (!requestIds.length) return false;
		const { questions } = requestIds.length === 1 ? await this.t3.tool('t3_pending_request', { action: 'read', threadId, requestId: requestIds[0] }) : {};
		if (questions?.length !== 1) { this.say('It asks several things at once. Please answer those in T3 Code.'); return true; }
		const [question] = questions;
		const picked = question.options?.[Number(text) - 1] ?? question.options?.find((option) => option.label.toLowerCase() === text.toLowerCase());
		await this.t3.tool('t3_pending_request', { action: 'respond', threadId, requestId: requestIds[0], answers: { [question.id]: picked ? picked.value ?? picked.label : text } });
		return true;
	}

	async follow() {
		const { state } = this;
		if (!state.run) return;
		const threadId = state.thread;
		const now = await this.t3.tool('t3_thread_wait', { threadId, runId: state.run, timeoutMs: 1000 });
		if (now.timedOut || !ENDED.has(now.status)) {
			const { thread } = await this.t3.tool('t3_thread_read', { threadId, limit: 1 });
			if (!thread.pendingRequestCount) { if (state.asked) { state.asked = null; save(state); } return; }
			const { requestIds } = await this.t3.tool('t3_pending_request', { action: 'list', threadId });
			const key = requestIds[0] ?? 'permission';
			if (state.asked === key) return;
			state.asked = key;
			if (!requestIds.length) return this.say('It asks for permission to do something. Please look in T3 Code and allow or refuse it there.');
			const { questions } = await this.t3.tool('t3_pending_request', { action: 'read', threadId, requestId: key });
			return this.say(questions.map((question) => [question.question, ...(question.options ?? []).map((option, n) => `${n + 1}. ${option.label}`)].join('\n')).join('\n\n'));
		}
		const answers = [];
		let after = state.after;
		for (;;) {
			const page = await this.t3.tool('t3_thread_read', { threadId, afterPosition: after, limit: 100, maxCharsPerItem: 20_000 });
			answers.push(...page.items.filter((item) => item.type === 'assistant_message' && item.runId === state.run && item.text?.trim()).map((item) => item.text));
			after = page.nextPosition ?? after;
			if (!page.hasMore || page.nextPosition == null) break;
		}
		const ended = now.status === 'completed' || now.status === 'idle' ? '' : now.status.startsWith('interrupt') || now.status.startsWith('cancel') || now.status === 'stopped' ? 'Stopped.' : 'It ended with an error. T3 Code shows more.';
		Object.assign(state, { run: null, after, asked: null });
		this.say([answers.at(-1), ended].filter(Boolean).join('\n\n') || 'Done, without a written answer. T3 Code shows what it did.');
	}

	async round() {
		await this.listen();
		try { await this.follow(); } catch (error) { if (error.refused) { Object.assign(this.state, { run: null, asked: null }); this.say(`I lost track of that thread: ${error.message.slice(0, 300)}`); } else throw error; }
		await this.desk?.round();
		await this.deliver();
	}

	async run(stop = () => false) {
		let failed = 0;
		while (!stop()) {
			try { await this.round(); if (failed) log('Working again.'); failed = 0; } catch (error) {
				if (error instanceof SignedOut) {
					log(error.message);
					if (error.message.includes('T3 Code')) { this.say('My sign-in at T3 Code has ended (it lasts 30 days). Please run this on your computer: ' + RUN + ' setup'); await this.deliver().catch(() => {}); }
					throw error;
				}
				if (!failed++) log('Trying again:', error.message);
			}
			await wait(failed ? Math.min(60_000, 3000 * 2 ** Math.min(failed, 5)) : this.state.run || this.busyUntil > Date.now() ? 2000 : 3000);
		}
	}
}

// ── Commands ────────────────────────────────────────────────────────────────
function openPage(address) {
	console.log(`\nA page opens in your browser. If it does not, open this address:\n${address}\n`);
	const [program, ...args] = { darwin: ['open'], win32: ['rundll32', 'url.dll,FileProtocolHandler'] }[process.platform] ?? ['xdg-open'];
	spawn(program, [...args, address], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function chooseProject(state, wanted, ask) {
	const t3 = new Door('T3 Code', state, 't3');
	const projects = (await t3.tool('t3_project_list')).projects.filter((project) => !project.archivedAt && !project.deletedAt);
	if (!projects.length) throw new Error('T3 Code has no project yet. Add one there first.');
	const name = (project) => project.title ?? project.name;
	let found = !wanted && projects.length === 1 ? projects[0] : wanted && projects.find((project) => [project.projectId ?? project.id, name(project)?.toLowerCase()].includes(wanted.toLowerCase()));
	if (!found) {
		projects.forEach((project, n) => console.log(`${n + 1}. ${name(project)}  ${project.workspaceRoot ?? ''}`));
		found = projects[Number(await ask('Which project should your private chat with this computer work in? Number: ')) - 1];
	}
	if (!found) throw new Error('No such project.');
	const usual = found.defaultModelSelection;
	const models = (await t3.tool('orchestrator_capabilities')).providers.flatMap((provider) => provider.constraints?.includes('Provider instance is disabled.') ? [] : provider.models.map((model) => ({ text: `${provider.displayName}: ${model.label ?? model.id}`, pick: { instanceId: provider.providerInstanceId, model: model.id } })));
	models.forEach((model, n) => console.log(`${n + 1}. ${model.text}`));
	const number = (await ask(usual ? `Which model? Number, or Enter for the project's own (${usual.model}): ` : 'Which model? Number: ')).trim();
	const model = number ? models[Number(number) - 1]?.pick : null;
	if (number ? !model : !usual) throw new Error('No such model.');
	Object.assign(state, { model, project: { id: found.projectId ?? found.id, title: name(found) }, thread: null, run: null, asked: null });
	save(state);
	console.log(`Messages from Wabi go to: ${state.project.title}`);
}

const service = (...args) => spawnSync('systemctl', ['--user', ...args], { stdio: 'inherit' }).status === 0;

function startWithComputer() {
	if (process.platform !== 'linux') throw new Error(`Only Linux with systemd can do this. Use: ${RUN} run`);
	const path = join(homedir(), '.config/systemd/user', UNIT);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `[Unit]\nDescription=Wabi: this computer, through T3 Code\n\n[Service]\nExecStart="${process.execPath}" "${SELF}" run\nRestart=on-failure\nRestartSec=30\nRestartPreventExitStatus=78\nNoNewPrivileges=yes\nMemoryMax=300M\n\n[Install]\nWantedBy=default.target\n`);
	// Restarted also when it ran already: the program may be a newer one.
	if (!service('daemon-reload') || !service('enable', UNIT) || !service('restart', UNIT)) throw new Error(`systemd did not start it. Use: ${RUN} run`);
	console.log('It runs, and starts with your computer.');
}

/** Where T3 Code listens on this computer. */
function t3Address() {
	if (process.env.WABI_T3_URL) return process.env.WABI_T3_URL;
	const said = spawnSync('t3', ['mcp', 'url', '--json'], { encoding: 'utf8', shell: process.platform === 'win32' }).stdout?.match(/\{.*\}/)?.[0];
	const url = said && JSON.parse(said).url;
	if (!url) throw new Error('T3 Code is not running here. Open it and run this again.');
	return url;
}

async function main([command = 'help', ...rest]) {
	const state = load();
	const input = createInterface({ input: process.stdin, output: process.stdout });
	const ask = (question) => input.question(question);
	try {
		if (command === 'setup') {
			const given = rest.join(' ') || (state.wabi ? '' : await ask('Paste the address from Wabi (Settings > My AI > My computer): '));
			const link = given.match(/https?:\/\/[^\s"'<>]+\/mcp\/[A-Za-z0-9_-]+/)?.[0];
			if (given.trim() && !link) throw new Error('There is no Wabi address in that.');
			// Before anything is asked in Wabi: without T3 Code there is nothing to connect.
			const local = t3Address();
			if (link) { const { t3, project, dispatch } = state; const wabi = await signIn(link, openPage); for (const key of Object.keys(state)) delete state[key]; Object.assign(state, { t3, project, ...(dispatch ? { dispatch } : {}), wabi }); save(state); console.log('Connected to Wabi.'); }
			if (!state.wabi) throw new Error('An address is needed.');
			console.log('Now T3 Code. "Supervised" asks you before anything is changed. It cannot pass work to a session that has more rights than that; for those, choose "Auto".');
			state.t3 = await signIn(local, openPage); save(state); console.log('Connected to T3 Code.');
			if (!state.project) await chooseProject(state, null, ask);
			if (process.platform === 'linux') { startWithComputer(); console.log('What is left of your AIs shows in Wabi within a minute.'); }
			else console.log(`Leave a window open with this running:\n  ${RUN} run\nStarting by itself with the computer is there on Linux only for now.`);
			console.log(`\nTo let one of your AIs pass work to the GPT sessions here:\n  ${RUN} dispatch`);
		} else if (command === 'project') {
			await chooseProject(state, rest.join(' '), ask);
			if (process.platform === 'linux' && existsSync(join(homedir(), '.config/systemd/user', UNIT))) service('try-restart', UNIT);
		} else if (command === 'dispatch') {
			if (!state.wabi || !state.t3) throw new Error(`Run this first: ${RUN} setup`);
			await chooseDispatch(state, new Door('Wabi', state, 'wabi'), new Door('T3 Code', state, 't3'), ask, save);
			if (process.platform === 'linux' && existsSync(join(homedir(), '.config/systemd/user', UNIT))) service('try-restart', UNIT);
		} else if (command === 'run') {
			if (!state.wabi || !state.t3 || !state.project) throw new Error(`Run this first: ${RUN} setup`);
			input.close(); log(`Wabi private chat <-> T3 Code project ${state.project.title}`);
			await new Bridge(state).run();
		} else if (command === 'install') {
			startWithComputer();
		} else if (command === 'uninstall') {
			service('disable', '--now', UNIT); console.log(`Stopped. Your sign-ins are still in ${FILE}; end them in Wabi and in T3 Code (Settings > Sharing & access).`);
		} else console.log(`${RUN} setup [address] | project [name] | dispatch | run | install | uninstall`);
	} finally { input.close(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import('node:fs')).realpathSync(process.argv[1])) {
	main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = error instanceof SignedOut ? 78 : 1; });
}
