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
import { asObject, chooseDispatch, Desk, effortIn, effortNow, effortOf, limitsText, noOrders, readLimits, setEffort, webLink, withEffort } from './dispatch.mjs';
import { asked, chooseShown, everyChat, newestFirst, RUNNING, Shown, shows, written } from './chats.mjs';

const FILE = process.env.WABI_T3_STATE || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'wabi-t3', 'state.json');
const SHOWN = new Shown(join(dirname(FILE), 'shown.json'));
const UNIT = 'wabi-t3.service';
const SELF = fileURLToPath(import.meta.url);
/** How this file is started again: nothing is put on the PATH. */
export const RUN = `node "${SELF}"`;
const PART = 3500; // Wabi takes 4000 characters a message.
const PARTS = 3; // Wabi takes 6 messages an hour without an answer.
const ENDED = new Set(['completed', 'failed', 'cancelled', 'canceled', 'interrupted', 'stopped', 'rolled_back', 'idle']);
const HELP = 'Write here and it goes to T3 Code; the answer comes back here.\n!new — start a fresh thread (you can put the first message behind it)\n!stop — stop what is running\n!status — what is going on\n!effort low, medium or high — how hard it thinks, from the next message on\n!model — which model it runs on, and which there are\n!limits — how much of each AI is left\n!chats — all your chats in T3 Code, those that wait for you first (a word behind it searches the names)\n!open 3 — read number 3 of that list; !open alone looks at it again\n!back — back to your own chat with me\nWhile you read another chat, !model and !effort are about that one. You cannot write into it from here; that goes in your DMs, under Your computer.\nPermission requests are answered in T3 Code only.';
const QUIET = 5 * 60_000; // Nothing has happened for this long: ask less often.
const LONG = 10 * 60_000; // Work that takes longer than this is mentioned once.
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
	/** Once for everybody who waits for it: a second try with the same key would end the sign-in. */
	refresh() { return this.renewing ??= this.renew().finally(() => { this.renewing = null; }); }
	async renew() {
		if (!this.at.refresh) throw new SignedOut(`The sign-in at ${this.name} has ended. Run: ${RUN} setup`);
		const response = await fetch(this.at.tokenUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000), body: new URLSearchParams({ grant_type: 'refresh_token', client_id: this.at.client, refresh_token: this.at.refresh }) });
		if (response.status === 400 || response.status === 401) throw new SignedOut(`The sign-in at ${this.name} has ended. Run: ${RUN} setup`);
		if (!response.ok) throw new Error(`${this.name} answered ${response.status}`);
		const tokens = await response.json();
		Object.assign(this.at, { access: tokens.access_token, refresh: tokens.refresh_token ?? this.at.refresh, until: Date.now() + (tokens.expires_in ?? 3600) * 1000 });
		save(this.state);
	}
	async rpc(method, params, again = true) {
		const { session } = this; // Two calls can be on their way when T3 Code starts anew.
		if (this.at.refresh && this.at.until < Date.now() + 60_000) await this.refresh();
		const response = await fetch(this.at.url, {
			method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
			headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${this.at.access}`, 'MCP-Protocol-Version': '2025-06-18', ...(session ? { 'Mcp-Session-Id': session } : {}) },
			body: JSON.stringify({ jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: randomUUID() }), method, params }),
		});
		if (response.status === 401) {
			if (!again) throw new SignedOut(`The sign-in at ${this.name} has ended. Run: ${RUN} setup`);
			await this.refresh();
			return this.rpc(method, params, false);
		}
		if (response.status === 404 && session) { if (this.session === session) { this.session = null; this.open = false; } throw new Error(`${this.name} was restarted`); }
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
	async greet() {
		await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wabi-t3-bridge', version: '0.1.0' } });
		await this.rpc('notifications/initialized', {});
		this.open = true;
	}
	async tool(name, args = {}) {
		if (!this.open) await (this.greeting ??= this.greet().finally(() => { this.greeting = null; }));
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

/** One question of several, with its options as numbers. */
export function ask(questions, n) {
	const { question, options = [], multiSelect } = questions[n];
	return [questions.length > 1 && `Question ${n + 1} of ${questions.length}`, question, ...options.map((option, at) => `${at + 1}. ${option.label}`), multiSelect && options.length > 1 && 'You can pick several, like this: 1, 2'].filter(Boolean).join('\n').trim();
}
/** What was meant: a number or a name from the options, or own words. Null for a number that is not there. */
export function pick({ options = [], multiSelect }, text) {
	const value = (option) => option.value ?? option.label;
	const numbers = /^\d[\d,\s]*$/.test(text);
	if (multiSelect && numbers) {
		const several = [...new Set(text.match(/\d+/g))].map((number) => options[Number(number) - 1]);
		if (several.every(Boolean)) return several.map(value);
	}
	const one = options[Number(text) - 1] ?? options.find((option) => option.label.toLowerCase() === text.toLowerCase());
	if (!one && options.length && numbers) return null;
	return one ? value(one) : text;
}
/** T3 Code does not tell the AI that an answer came through its tools. So the answer says it: some things need the person in T3 Code itself. */
const FROM_WABI = '(answered in Wabi, not in T3 Code)';
const marked = (answers) => Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, `${[answer].flat().join(', ')} ${FROM_WABI}`]));
/** One that takes only its own options word for word has no room for that. */
const exact = ({ allowCustomAnswer, options = [] }) => allowCustomAnswer === false || options.some((option) => option.value !== undefined && option.value !== option.label);
/** A field for a number, a date or an address takes nothing beside it, and T3 Code does not say which ones are. */
const bare = (text) => /^([\d\s.,:/TZE+-]*\d[\d\s.,:/TZE+-]*|true|false|[^\s@]+@[^\s@]+|[a-z][a-z\d+.-]*:\/\/\S+)$/i.test(text);
const plain = (title) => title.replace(/[[\]\\\n]/g, ' ');
/** T3 Code's word "waiting" is about work in the background, not about the person. */
const doing = (thread) => thread.waitingForInput || thread.pendingRequestCount ? 'waits for you' : RUNNING.has(thread.status) ? 'working' : thread.status === 'waiting' ? 'waits for something in the background' : thread.status === 'failed' ? 'ended with an error' : 'finished';

export class Bridge {
	constructor(state, wabi = new Door('Wabi', state, 'wabi'), t3 = new Door('T3 Code', state, 't3')) {
		Object.assign(this, { state, wabi, t3 });
		state.outbox ??= [];
		// Limits are reported from the start. Orders need `dispatch`: until then no AI may give one.
		state.dispatch ??= noOrders();
		this.busyUntil = Date.now();
		this.desk = new Desk({ state, wabi, t3, save, log, SignedOut, shown: SHOWN, say: (text) => this.say(text) });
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
		this.busyUntil = Date.now() + QUIET;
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
		const [, command, rest = ''] = text.match(/^!(new|stop|status|limits|effort|model|help|chats|open|back)\b\s*([\s\S]*)$/i) ?? [];
		const word = command?.toLowerCase();
		if (state.look && !await this.mayStill(state.look, ['model', 'effort', 'status'].includes(word))) {
			state.look = null; save(state);
			const back = 'The chat you were reading is not shown in Wabi any more. You are back in your own chat with me.';
			if (!['chats', 'open', 'back', 'help', 'limits'].includes(word)) return this.say(`${back} I sent nothing, so please write it again if it was for me.`);
			if (word !== 'back') this.say(back);
		}
		// Nothing meant for another chat may end up in the person's own.
		if (state.look && (!word || word === 'stop' || word === 'new')) return this.say(`You are reading “${state.look.title}”. I cannot write into other chats from here, so I sent nothing. Do it in your DMs under Your computer, or in T3 Code. Send !back first if it was for your own chat with me.`);
		switch (word) {
			case 'chats': return this.chats(rest.trim());
			case 'open': return this.open(rest.trim());
			case 'back':
				state.look = null; save(state);
				return this.say('You are back in your own chat with me.');
			case 'help': return this.say(HELP);
			case 'limits': return this.say(limitsText(readLimits()));
			case 'stop':
				if (!state.run) return this.say('Nothing is running.');
				await this.t3.tool('t3_thread_interrupt', { threadId: state.thread });
				return;
			case 'status': {
				if (state.look) this.say(`You are reading “${state.look.title}”. This is about your own chat with me:`);
				const { level } = await this.effortIfKnown(state.thread ? { id: state.thread, place: {} } : null);
				if (!state.thread) return this.say(`Project: ${state.project.title}. No thread yet; your next message starts one.${level ? `\nEffort: ${level}` : ''}`);
				const { thread } = await this.t3.tool('t3_thread_read', { threadId: state.thread, limit: 1 });
				return this.say(`Project: ${state.project.title}\nThread: [${plain(thread.title)}](${webLink(thread.link, thread.threadId)})\nNow: ${thread.pendingRequestCount ? 'waiting for you in T3 Code' : thread.status}\nModel: ${thread.model}${level ? `\nEffort: ${level}` : ''}`);
			}
			case 'effort': {
				const { option, level } = await this.effort();
				if (!option) return this.say('This model has no effort to set.');
				const wanted = rest.trim().toLowerCase();
				if (!option.values.includes(wanted)) return this.say(`Effort is ${level ?? 'unknown'}. To change it, write !effort and one of: ${option.values.join(', ')}.`);
				const { chat } = this;
				if (chat) await this.change(() => setEffort(this.t3, chat.id, wanted, chat.place));
				if (state.look) return this.say(`Effort of “${state.look.title}” is ${wanted} from its next message on.`);
				state.effort = wanted; save(state);
				return this.say(`Effort is ${wanted} from your next message on, also in new threads.${state.run ? ' What runs now is not changed.' : ''}`);
			}
			case 'model': return this.model(rest.trim());
			case 'new':
				if (state.run) return this.say('The thread is still working. Send !stop first, or wait.');
				Object.assign(state, { thread: null, asked: null, form: null }); save(state);
				if (!rest) return this.say('Your next message starts a new thread.');
				text = rest;
		}
		if (!text) return;
		if (state.thread && await this.answer(text)) return;
		// T3 Code leaves its mark (not typed there) off a text that begins like a command.
		if (/^(?:\/|\p{Sc})/u.test(text)) text = `From Wabi:\n\n${text}`;
		if (state.thread) {
			const { items } = await this.t3.tool('t3_thread_read', { threadId: state.thread, limit: 1 });
			const sent = await this.t3.tool('t3_thread_send', { threadId: state.thread, message: text, mode: 'auto' });
			if (state.run !== sent.runId) Object.assign(state, { run: sent.runId, since: Date.now(), after: state.run ? state.after : items[0]?.position ?? -1 });
		} else {
			const picked = state.effort ? await this.effortIfKnown() : {};
			const modelSelection = picked.option?.values.includes(state.effort) ? withEffort(picked.selection, picked.option, state.effort) : state.model;
			const made = await this.t3.tool('t3_thread_launch', { projectId: state.project.id, title: text.split('\n')[0].slice(0, 80), generateTitle: true, runtimeMode: 'approval-required', message: text, ...(modelSelection ? { modelSelection } : {}) });
			Object.assign(state, { thread: made.threadId, run: made.runId, since: Date.now(), after: -1 }); save(state);
			// Where this work can be found again. It has started, with or without this line.
			const about = await this.t3.tool('t3_thread_read', { threadId: made.threadId, limit: 1 }).catch(() => null);
			if (about?.thread?.link) this.say(`New thread: ${webLink(about.thread.link, made.threadId)}`);
		}
		state.asked = null; save(state);
	}

	/** As `effort`, for where it is a side matter: a T3 Code that refuses to tell stops nothing. */
	async effortIfKnown(chat = this.chat) {
		try { return await this.effort(chat); } catch (error) { if (error.refused) return {}; throw error; }
	}
	/** The chat that !model and !effort are about: the one that is read, else the person's own. Null before there is one. */
	get chat() {
		const { look, thread } = this.state;
		if (look) return { id: look.id, place: look.env ? { environmentId: look.env } : {} };
		return thread ? { id: thread, place: {} } : null;
	}
	/** Changes a chat, and says it in plain words when T3 Code does not let this program. */
	async change(work) {
		try { return await work(); } catch (error) {
			if (error.refused && /only threads that link started/.test(error.message)) error.message = 'T3 Code lets me only look at chats on that machine, because its link has no full access. Please do it in T3 Code.';
			else if (error.refused && /above (this caller|the environment link)/.test(error.message)) error.message = 'That chat may do more on your computer than I may, so I cannot change it. Please do it in T3 Code.';
			throw error;
		}
	}
	/** What the chat runs on, or what the next new one would. */
	async selection(chat = this.chat) {
		const { state } = this;
		return chat ? (await this.t3.tool('t3_thread_configure', { threadId: chat.id, ...chat.place })).modelSelection
			: state.model ?? (await this.t3.tool('t3_project_list')).projects.find((project) => (project.projectId ?? project.id) === state.project.id)?.defaultModelSelection;
	}
	/** Shows the models, or changes to one: a number of the list, or its name. */
	async model(wanted) {
		const { state, chat } = this;
		const place = chat?.place ?? {};
		const selection = await this.selection();
		const number = /^\d+$/.test(wanted);
		const { providers } = await this.t3.tool('orchestrator_capabilities', { ...place, ...(wanted && !number ? { search: wanted.slice(0, 200) } : {}) });
		// A chat that has begun stays with the AI it has; what it knows would not fit another.
		const models = providers.filter((provider) => !provider.constraints?.includes('Provider instance is disabled.') && (!chat || provider.providerInstanceId === selection?.instanceId))
			.flatMap((provider) => provider.models.map((model) => ({ instanceId: provider.providerInstanceId, model: model.id, name: model.label ?? model.id, by: provider.displayName ?? provider.providerInstanceId, options: model.options ?? [] })));
		const about = state.look ? `“${state.look.title}”` : chat ? 'Your chat with me' : 'A new chat with me';
		const named = (list) => list.map((model, n) => `${n + 1}. ${chat ? '' : `${model.by}: `}${model.name}`).join('\n');
		const key = chat ? `${place.environmentId ?? ''}:${chat.id}` : 'new';
		let found = null;
		if (number) {
			// The numbers stay those that were shown for this chat.
			found = state.models?.key === key ? state.models.list[Number(wanted) - 1] : null;
			if (!found) return this.say('Send !model first. Then !model and a number from that list.');
		} else if (wanted) {
			const exact = models.filter((model) => [model.model, model.name].some((name) => name.toLowerCase() === wanted.toLowerCase()));
			found = exact.length === 1 ? exact[0] : models.length === 1 ? models[0] : null;
			if (!found && !models.length) return this.say(`I know no model called “${wanted.slice(0, 100)}”${chat ? ' that this chat can change to' : ''}. !model shows the ones there are.`);
		}
		if (!found) {
			state.models = { key, list: models }; save(state);
			return this.say(`${about} runs on ${selection?.model ?? 'no model yet'}. To change it, write !model and a number:\n${named(models)}${providers.some((provider) => provider.omittedModels) ? '\nThere are more: !model and a part of the name finds them.' : ''}${chat && !state.look ? '\nFor another AI send !new first.' : ''}`);
		}
		let next = { instanceId: found.instanceId, model: found.model };
		if (chat) {
			if (selection.instanceId === found.instanceId && selection.model === found.model) return this.say(`${about} runs on ${found.name} already.`);
			// T3 Code replaces everything that is set. What the new model has too stays, above all the effort.
			const has = (id, value) => found.options.some((option) => option.id === id && option.values?.includes(value));
			next.options = Object.fromEntries(Object.entries(asObject(selection.options)).filter(([id, value]) => has(id, value)));
			const level = effortNow(selection, await effortOf(this.t3, selection, place)), effort = effortIn(found);
			if (effort?.values.includes(level)) next = withEffort(next, effort, level);
			await this.change(() => this.t3.tool('t3_thread_configure', { threadId: chat.id, ...place, modelSelection: next }));
		}
		if (state.look) return this.say(`${about} runs on ${found.name} from its next message on.`);
		state.model = { instanceId: found.instanceId, model: found.model }; save(state);
		return this.say(`${found.name} from your next message on, also in new chats with me.${state.run ? ' What runs now is not changed.' : ''}`);
	}
	/** The effort of the chat, or of the next one: { selection, option, level }. */
	async effort(chat = this.chat) {
		const { state } = this;
		const selection = await this.selection(chat);
		if (!selection) return {};
		const option = await effortOf(this.t3, selection, chat?.place);
		const wanted = !chat && option?.values.includes(state.effort) ? state.effort : null;
		return { selection, option, level: wanted ?? effortNow(selection, option) };
	}

	/** Whether the person chose on this computer that Wabi may show it. */
	may(thread) { return shows(SHOWN.read().show, thread); }
	/** The same for the chat that is open. `now`: it may have moved to another project since, so T3 Code is asked. */
	async mayStill({ id, project, env }, now) {
		if (!this.may({ projectId: project, env })) return false;
		if (!now || SHOWN.read().show === 'all') return true;
		const { thread } = await this.t3.tool('t3_thread_read', { threadId: id, ...(env ? { environmentId: env } : {}), limit: 1 });
		return this.may({ projectId: thread.projectId, env });
	}
	/** Every chat that is not put away and whose project may show, on this computer and on those linked to it in T3 Code. Those that wait for the person come first. */
	async chats(search) {
		const { state } = this;
		const { show } = SHOWN.read();
		if (!show) return this.say(`This computer shows none of its chats in Wabi. To change that, run this on it: ${RUN} show`);
		const { threads, off } = await everyChat(this.t3, SignedOut, { search });
		const away = off.filter(({ env }) => asked(show, env)).map(({ on }) => on);
		const missing = away.length ? `\n${away.map(plain).join(' and ')} ${away.length === 1 ? 'does' : 'do'} not answer, so the chats there are missing here.` : '';
		const found = threads.filter((thread) => shows(show, thread) || (!thread.env && thread.threadId === state.thread)).sort(newestFirst);
		const shown = found.slice(0, 60);
		if (!shown.length) return this.say(search ? `No chat has “${search.slice(0, 200)}” in its name.${missing}` : `There is no chat in T3 Code that is still open.${missing}`);
		// The numbers stay those of this list until the next one is asked for.
		state.list = shown.map((thread) => ({ id: thread.threadId, title: plain(thread.title), project: thread.projectId, ...(thread.env ? { env: thread.env } : {}) })); save(state);
		const waiting = found.filter((thread) => thread.waitingForInput).length;
		this.say(`${waiting ? `${waiting} ${waiting === 1 ? 'waits' : 'wait'} for you.` : 'None waits for you.'} Read one with !open and its number.\n\n${shown.map((thread, n) => `${n + 1}. ${plain(thread.title).slice(0, 90)} · ${doing(thread)}${thread.on ? ` · on ${plain(thread.on)}` : ''}${!thread.env && thread.threadId === state.thread ? ' · your own chat with me' : ''}`).join('\n')}${found.length > shown.length ? `\nAnd ${found.length - shown.length} more. !chats with a word behind it searches the names.` : ''}${missing}`);
	}

	/** Shows one chat: what it was told last and its newest words. Reads only. */
	async open(number) {
		const { state } = this;
		const wanted = number ? /^\d+$/.test(number) ? state.list?.[Number(number) - 1] : null : state.look ?? (state.thread && { id: state.thread });
		if (!wanted) return this.say(state.list ? `Write !open and a number from 1 to ${state.list.length}. !chats shows the list.` : 'Send !chats first. Then !open and a number from that list.');
		const threadId = wanted.id, own = !wanted.env && threadId === state.thread;
		const place = wanted.env ? { environmentId: wanted.env } : {};
		const hidden = 'That chat is not shown in Wabi: its project was left out on your computer. You are in your own chat with me.';
		if (!own && !this.may({ projectId: wanted.project, env: wanted.env })) { state.look = null; save(state); return this.say(hidden); }
		// Before it is read: what is written next must not go to the person's own chat when this fails.
		state.look = own ? null : wanted; save(state);
		const { thread, items } = await this.t3.tool('t3_thread_read', { threadId, ...place, limit: 60, maxCharsPerItem: 20_000 });
		// It may have moved to another project since the list.
		if (!own && !this.may({ projectId: thread.projectId, env: wanted.env })) { state.look = null; save(state); return this.say(hidden); }
		const title = plain(thread.title);
		const words = items.filter((item) => item.text?.trim() && written(item)).sort((a, b) => a.position - b.position);
		const told = words.filter((item) => item.type === 'user_message').at(-1);
		const said = words.filter((item) => item.type === 'assistant_message').at(-1);
		const short = (text) => text.length > 500 ? `${text.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '')} …` : text;
		const asks = thread.pendingRequestCount ? await this.asks(threadId, place) : null;
		this.say([
			`[${title}](${webLink(thread.link, threadId)})\n${own ? 'Your own chat with me' : 'Reading only'} · ${doing(thread)}`,
			asks && `${asks}\n${own ? '' : 'Please answer in T3 Code.'}`.trim(),
			told && `${own ? 'Last message to it' : told.createdBy === 'user' ? 'You wrote last' : 'Another chat or program wrote last'}:\n${short(told.text.trim())}`,
			said ? `${told && said.position < told.position ? 'Its words before that' : 'Its newest words'}:\n${said.text.trim()}` : 'It has not written anything yet.',
		].filter(Boolean).join('\n\n'));
	}
	async asks(threadId, place) {
		const { requestIds } = await this.t3.tool('t3_pending_request', { action: 'list', threadId, ...place });
		if (!requestIds.length) return 'It asks for permission to do something.';
		const { questions } = await this.t3.tool('t3_pending_request', { action: 'read', threadId, ...place, requestId: requestIds[0] });
		if (!this.state.look) return `It asks:\n${ask(questions, Math.max(0, questions.findIndex((question) => !Object.hasOwn(this.state.form?.answers ?? {}, question.id))))}`;
		return `It asks:\n${questions.map((_, n) => ask(questions, n)).join('\n\n')}`;
	}
	/** News of the person's own chat, also while they read another one. */
	own(text) { this.say(this.state.look ? `From your own chat with me, not the one you are reading (!back takes you there):\n\n${text}` : text); }
	/** Answers were collected for a question that is gone. */
	gone() {
		const { sending } = this.state.form;
		this.state.form = null; save(this.state);
		this.own(sending ? 'Those questions are gone. I do not know if your answers arrived; T3 Code shows it.' : 'Those questions are gone: answered in T3 Code, or no longer needed. Your answers from here were not sent.');
	}

	// Questions of the agent, one after another; the answers go in together. Never a permission request: T3 Code has no tool for that.
	async answer(text) {
		const { state } = this;
		const threadId = state.thread;
		const { requestIds } = await this.t3.tool('t3_pending_request', { action: 'list', threadId });
		if (state.form && !requestIds.includes(state.form.id)) { this.gone(); return true; }
		if (!requestIds.length) return false;
		const requestId = requestIds.includes(state.asked) ? state.asked : requestIds[0];
		const { questions } = await this.t3.tool('t3_pending_request', { action: 'read', threadId, requestId });
		if (!questions.length) { this.say('It asks something I cannot show. Please answer in T3 Code.'); return true; }
		if (state.asked !== requestId) {
			// Written before the question was seen here, so it is no answer to it.
			Object.assign(state, { asked: requestId, form: null }); save(state);
			this.say(`It has just asked something, so I did not pass that on. Please answer this first:\n\n${ask(questions, 0)}`);
			return true;
		}
		if (questions.some(exact)) { this.say('This question takes only its exact options, so I cannot say with the answer that it came from Wabi. Please answer it in T3 Code.'); return true; }
		const answers = { ...state.form?.answers };
		const open = () => questions.findIndex((question) => !Object.hasOwn(answers, question.id));
		const now = questions[open()];
		if (state.outbox.some((part) => part.endsWith(ask(questions, open())))) {
			// Still on its way here: whoever wrote this cannot have seen it.
			this.say('You wrote that before you could see the question above, so I did not take it as the answer.');
			return true;
		}
		const picked = pick(now, text);
		if (picked === null) { this.say(`${text} is not one of the numbers above. If you mean the number itself, put a word with it.`); return true; }
		if (!now.options?.length && bare(text.trim())) { this.say('This may go into a field that takes only a number, a date or an address, and then I cannot say with it that it came from Wabi. If the question wants words, put a word with it. Otherwise please answer in T3 Code.'); return true; }
		answers[now.id] = picked;
		if (open() >= 0) { state.form = { id: requestId, answers }; save(state); this.say(ask(questions, open())); return true; }
		// Written down first: when no word comes back, nobody may say that they were not sent.
		const before = state.form;
		state.form = { id: requestId, answers: before?.answers ?? {}, sending: true }; save(state);
		try { await this.t3.tool('t3_pending_request', { action: 'respond', threadId, requestId, answers: marked(answers) }); } catch (error) {
			if (error.refused) { state.form = before; save(state); }
			throw error;
		}
		state.form = null; save(state);
		return true;
	}

	async follow() {
		const { state } = this;
		if (!state.run) return;
		const threadId = state.thread;
		const now = await this.t3.tool('t3_thread_wait', { threadId, runId: state.run, timeoutMs: 1000 });
		if (now.timedOut || !ENDED.has(now.status)) {
			const { thread } = await this.t3.tool('t3_thread_read', { threadId, limit: 1 });
			if (!thread.pendingRequestCount) { if (state.form) this.gone(); if (state.asked) { state.asked = null; save(state); } return this.stillWorking(); }
			const { requestIds } = await this.t3.tool('t3_pending_request', { action: 'list', threadId });
			if (state.form && !requestIds.includes(state.form.id)) this.gone();
			const key = requestIds[0] ?? 'permission';
			if (state.asked === key || requestIds.includes(state.asked)) return;
			if (!requestIds.length) { state.asked = key; return this.own('It asks for permission to do something. Please look in T3 Code and allow or refuse it there.'); }
			const { questions } = await this.t3.tool('t3_pending_request', { action: 'read', threadId, requestId: key });
			// Only now: a question that could not be read was not shown.
			state.asked = key;
			return this.own(questions.length ? ask(questions, 0) : 'It asks something I cannot show. Please answer in T3 Code.');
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
		// Some questions stay open when the turn is over.
		const { requestIds } = state.asked ? await this.t3.tool('t3_pending_request', { action: 'list', threadId }) : { requestIds: [] };
		if (state.form && !requestIds.includes(state.form.id)) this.gone();
		Object.assign(state, { run: null, after, ...(requestIds.includes(state.asked) ? {} : { asked: null, form: null }) });
		this.own([answers.at(-1), ended].filter(Boolean).join('\n\n') || 'Done, without a written answer. T3 Code shows what it did.');
	}

	/** Once for each piece of work that takes long, so that silence does not look like a fault. */
	stillWorking() {
		const { state } = this;
		if (!state.since || Date.now() - state.since < LONG) return;
		state.since = null;
		this.own('Still working on it.');
	}

	/** How long until the next look. An order waits twelve seconds until it is told as taken: that is two looks. */
	pace() {
		if (this.desk.updates.length || this.desk.writer.due) return 500;
		if (this.desk.reader.due) return 700;
		if (this.desk.reader.grown) return 1000;
		if (this.state.run || this.desk.reader.active || this.desk.writer.busy || this.busyUntil > Date.now()) return 2000;
		return Date.now() - this.busyUntil < QUIET || this.state.dispatch.jobs.some((job) => !job.over) ? 3000 : 5000;
	}

	async round() {
		await this.listen();
		let lost;
		try { await this.follow(); } catch (error) { if (error.refused) { Object.assign(this.state, { run: null, asked: null, form: null }); this.own(`I lost track of that thread: ${error.message.slice(0, 300)}`); } else if (error instanceof SignedOut) throw error; else lost = error; }
		// Also when T3 Code is closed: Wabi hears that, and what is left of the AIs.
		await this.desk?.round();
		await this.deliver();
		if (lost) throw lost;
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
			await wait(failed ? Math.min(30_000, 3000 * 2 ** Math.min(failed, 5)) : this.pace());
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
	Object.assign(state, { model, project: { id: found.projectId ?? found.id, title: name(found) }, thread: null, run: null, asked: null, form: null });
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
			if (link) { const { t3, project, dispatch } = state; const wabi = await signIn(link, openPage); if (state.wabi?.url !== link) { for (const key of Object.keys(state)) delete state[key]; Object.assign(state, { t3, project, ...(dispatch ? { dispatch } : {}) }); SHOWN.write(null, false, null); } state.wabi = wabi; save(state); console.log('Connected to Wabi.'); }
			if (!state.wabi) throw new Error('An address is needed.');
			console.log('Now T3 Code. "Supervised" asks you before anything is changed. It cannot pass work to a session that has more rights than that; for those, choose "Auto". To write from Wabi into chats that run with full access, it needs "Full access" too; then it can do on this computer what those chats can.');
			state.t3 = await signIn(local, openPage); save(state); console.log('Connected to T3 Code.');
			if (!state.project) await chooseProject(state, null, ask);
			await chooseShown(SHOWN, new Door('T3 Code', state, 't3'), SignedOut, ask);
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
		} else if (command === 'show') {
			if (!state.wabi || !state.t3) throw new Error(`Run this first: ${RUN} setup`);
			await chooseShown(SHOWN, new Door('T3 Code', state, 't3'), SignedOut, ask);
			if (process.platform === 'linux' && existsSync(join(homedir(), '.config/systemd/user', UNIT))) service('try-restart', UNIT);
		} else if (command === 'run') {
			if (!state.wabi || !state.t3 || !state.project) throw new Error(`Run this first: ${RUN} setup`);
			input.close(); log(`Wabi private chat <-> T3 Code project ${state.project.title}`);
			await new Bridge(state).run();
		} else if (command === 'install') {
			startWithComputer();
		} else if (command === 'uninstall') {
			service('disable', '--now', UNIT); console.log(`Stopped. Your sign-ins are still in ${FILE}; end them in Wabi and in T3 Code (Settings > Sharing & access).`);
		} else console.log(`${RUN} setup [address] | project [name] | show | dispatch | run | install | uninstall`);
	} finally { input.close(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import('node:fs')).realpathSync(process.argv[1])) {
	main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = error instanceof SignedOut ? 78 : 1; });
}
