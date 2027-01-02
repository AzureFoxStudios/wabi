// The T3 Code chats of this computer, for its owner's eyes in Wabi: the names while they look at
// the list, and the text of a chat while they have it open. Reads only, and never for an AI.
// Which projects may be shown is decided here, on this computer.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { webLink } from './dispatch.mjs';
import { exact, head, stamp } from './words.mjs';

const LOOK = 8000; // Between two looks at the list while somebody has it open.
const MOST = 250;
// Bytes, not characters: a Thai one takes three. Wabi takes 150,000 of chats, and 262,144 for the whole call.
const ROOM = 140_000, CALL = 250_000, NAMES = 90_000;
const LEAST = 8000; // What a call brings along on a line that breaks off with more.
const PAGE = 30;
const GRACE = 120_000; // A linked machine that is silent this long is named, and its chats leave the list.
const READING = 6000; // For all texts of one call together: orders must not wait for a chat.
const REST = 30_000;
const LATER = Symbol('later');
/** What a chat does right now, in one word. Never what it does it with: a command can hold a secret. */
const NOW = { assistant_message: 'writing', command_execution: 'command', file_change: 'files', file_search: 'search', web_search: 'search', dynamic_tool: 'tool', subagent: 'tool' };
const size = (text) => [...text].length; // As Wabi counts.
/** Says which words a piece goes on from, so that Wabi never hangs it onto others. */
const mark = (text) => text && createHash('sha256').update(text).digest('hex').slice(0, 16);

export const RUNNING = new Set(['preparing', 'queued', 'starting', 'running']);
/** T3 Code hands out a message while it is still being written, and marks it. */
export const written = (item) => !['pending', 'running', 'waiting'].includes(item.status);
export const within = (work, most) => { let timer; return Promise.race([work, new Promise((_, no) => { timer = setTimeout(() => no(new Error('No answer in time')), most); })]).finally(() => clearTimeout(timer)); };
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
/** At most so many characters, and never half of one: Wabi could not read the call then. */
const clip = (text, most) => String(text ?? '').slice(0, most).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
const plain = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

/** The other machines that T3 Code here is linked to. An older T3 Code knows none. */
export async function links(t3) {
	try { return (await t3.tool('t3_environment_links')).links ?? []; } catch (error) {
		// Said by T3 Code itself, and not a line that dropped: then chats would be missing without a word.
		if (!error.refused && /unknown tool|not found/i.test(error.message)) return [];
		throw error;
	}
}
/** Every chat that is not put away, here and on the linked machines, and the names of those that do not answer. */
export async function everyChat(t3, SignedOut, { search, projects = false } = {}) {
	const of = async (env) => {
		const place = env ? { environmentId: env } : {}, all = [];
		for (let cursor = 0; cursor != null && all.length < 500;) {
			const page = await t3.tool('t3_thread_list', { allProjects: true, includeSubagents: false, limit: 100, cursor, ...place, ...(search ? { titleContains: search.slice(0, 200) } : {}) });
			all.push(...page.threads);
			cursor = page.nextCursor ?? null;
		}
		const names = projects ? new Map((await t3.tool('t3_project_list', place)).projects.map((project) => [project.id, project.title])) : null;
		return names ? all.map((thread) => ({ ...thread, project: names.get(thread.projectId) ?? '' })) : all;
	};
	const all = await of(null), off = [];
	for (const link of await within(links(t3), 15_000)) {
		try {
			if (link.status !== 'reachable') throw new Error(link.status);
			all.push(...(await within(of(link.environmentId), 8000)).map((thread) => ({ ...thread, env: link.environmentId, on: plain(link.label) })));
		} catch (error) {
			if (error instanceof SignedOut) throw error;
			off.push({ env: link.environmentId, on: plain(link.label) });
		}
	}
	return { off, threads: all.filter((thread) => thread.relationshipToParent !== 'subagent' && !thread.movedTo && (thread.waitingForInput || !(thread.settledAt || thread.snoozedUntil))) };
}
export const rank = (thread) => thread.waitingForInput ? 0 : RUNNING.has(thread.status) || thread.status === 'waiting' ? 1 : 2;
export const newestFirst = (a, b) => rank(a) - rank(b) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const doing = (thread) => thread.waitingForInput ? 'asks' : RUNNING.has(thread.status) ? 'working' : thread.status === 'waiting' ? 'background' : thread.status === 'failed' ? 'failed' : 'finished';
/** Whether the person chose this project on this computer. A project of the same number on another machine is another one. */
export const shows = (show, thread) => show === 'all' || (Array.isArray(show) && show.some((project) => project.id === thread.projectId && (project.env ?? null) === (thread.env ?? null)));

const twice = (all) => new Set(all).size < all.length;
/**
 * A question as the person can answer it in Wabi. None when only T3 Code can: an answer from Wabi has to have room
 * to say so, and it names questions and options by their words, so none of them may be there twice.
 */
function answerable(id, questions) {
	const form = { id, questions: questions.map(({ id, question, options = [], multiSelect, minSelections, required }) => ({
		id, text: question, options: options.map(({ label, description }) => ({ label, about: description && description !== label ? description : '' })), several: !!multiSelect, least: minSelections ?? 1, must: required !== false,
	})) };
	return questions.length && questions.length <= 10 && !questions.some(exact) && !twice(questions.map(({ id }) => id)) && !questions.some(({ options = [] }) => twice(options.map(({ label }) => label))) && bytes(form) <= 12_000 ? form : null;
}
/** A machine without a chosen project is none of Wabi's business, not even that it is away. */
export const asked = (show, env) => show === 'all' || (Array.isArray(show) && show.some((project) => project.env === env));

/** What the person chose, in a file of its own: `show` changes it while the program runs, and the program must not write over it. */
export class Shown {
	constructor(file) { this.file = file; }
	/** `told`: whether Wabi has dropped what it had from before this choice. `into`: those that may be written to, when there are any. */
	read() {
		try { const { show, told, into } = JSON.parse(readFileSync(this.file, 'utf8')); return { show: show ?? null, told: !!told, ...(into ? { into } : {}) }; } catch (error) { return { show: null, told: error.code === 'ENOENT' }; }
	}
	write(show, told = false, into = this.read().into) {
		mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
		writeFileSync(`${this.file}.new`, JSON.stringify({ show, told, into }, null, 1), { mode: 0o600 });
		renameSync(`${this.file}.new`, this.file);
	}
}

export class Reader {
	constructor({ shown, t3, log, SignedOut }) {
		Object.assign(this, { shown, t3, log, SignedOut, show: null });
		this.rows = new Map(); this.away = []; this.lookedAt = 0; this.wanted = null; this.answered = new Set(); this.more = 0; this.restUntil = 0; this.heard = new Map(); this.rests = new Map(); this.turns = new Map(); this.part = 1; this.bit = 1; this.carried = 0; this.skip = false; this.unsure();
		// Of the open chats: the answer that is being written, what Wabi has of it, and what it gets with this call.
		this.now = new Map(); this.gave = new Map(); this.giving = new Map(); this.acts = new Map(); this.forms = new Map(); this.grows = false; this.grew = 0; this.grewAt = 0;
	}
	/** Nobody knows what arrived: the next names are a whole list again. */
	unsure() { this.base = null; this.sent = new Map(); this.sentAway = null; this.partly = false; }
	/** Wabi did not take it: nobody looks, as far as is known, until it says so again. */
	refused() { this.unsure(); this.wanted = null; this.answered.clear(); this.halt(); }
	/** Nothing half-written is kept, here or for the next call. */
	halt() { this.now.clear(); this.gave.clear(); this.giving.clear(); this.acts.clear(); this.forms.clear(); }
	/** The call broke off. The next one goes without chats, so that orders and answers get through, and then with less of them. */
	lost() {
		this.unsure();
		if (this.carried + this.grew <= LEAST) return;
		const least = LEAST / ROOM, less = (part) => Math.max(least, part / 4);
		this.skip = true;
		// A growing answer has a size of its own and gets smaller first: a finished one is not cut short because of it.
		if (this.carried <= LEAST || (this.grew > LEAST && this.bit > least)) this.bit = less(this.bit); else this.part = less(this.part);
	}
	/** Words came a moment ago in a chat that somebody reads. */
	get grown() { return this.active && this.now.size > 0 && Date.now() - this.grewAt < 10_000; }
	get active() { return Date.now() >= this.restUntil && (!!this.wanted?.looking || !!this.wanted?.open.length); }
	/** Somebody looks at an empty page. */
	get due() { return this.active && !this.blind && !!this.show && (!this.base || this.partly || this.wanted.open.some((open) => !this.answered.has(open.key) || (open.before !== null && !open.trouble))); }

	async look() {
		if (!this.looking && Date.now() - this.lookedAt >= LOOK) {
			this.lookedAt = Date.now();
			const chosen = JSON.stringify(this.show);
			// Beside the round, not in it: a machine that is slow to answer must not hold up orders.
			this.looking = everyChat(this.t3, this.SignedOut, { projects: true }).then(({ threads, off }) => {
				if (chosen !== JSON.stringify(this.show)) { this.lookedAt = 0; return; } // Chosen anew meanwhile.
				for (const { env } of threads) if (env) this.heard.set(env, this.lookedAt);
				const patient = new Set(off.filter(({ env }) => Date.now() - (this.heard.get(env) ?? 0) < GRACE).map(({ env }) => env));
				threads.push(...[...this.rows.values()].map(({ thread }) => thread).filter(({ env }) => patient.has(env)));
				this.away = off.filter(({ env }) => !patient.has(env) && asked(this.show, env)).map(({ on }) => on);
				let room = NAMES;
				const all = threads.filter((thread) => shows(this.show, thread)).sort(newestFirst);
				this.rows = new Map(all.slice(0, MOST).map((thread) => {
					const key = `${thread.env ?? 'here'}|${thread.threadId}`;
					// What works changes all the time, and the page says "now" for it anyway.
					const step = rank(thread) === 1 ? 600_000 : 60_000;
					return [key, { thread, chat: { key, title: clip(plain(thread.title), 200) || 'Chat', project: clip(plain(thread.project), 200), machine: thread.on ? clip(thread.on, 100) : null, doing: doing(thread), model: clip(thread.model, 100), by: clip(thread.providerInstanceId, 40), link: webLink(thread.link, thread.threadId), updatedAtMillis: Math.floor((Date.parse(thread.updatedAt) || 0) / step) * step } }];
				}).filter(([, { chat }]) => (room -= bytes(chat) + 1) >= 0));
				this.more = all.length - this.rows.size;
				this.read = true; this.blind = false;
			}).catch((error) => {
				if (error instanceof this.SignedOut) this.ended = error;
				else if (!this.blind) { this.blind = true; this.log('The chats of T3 Code cannot be read:', error.message); }
			}).finally(() => { this.looking = null; });
		}
		if (this.looking) await Promise.race([this.looking, new Promise((done) => { setTimeout(done, 1500); })]);
		if (this.ended) { const { ended } = this; this.ended = null; throw ended; }
	}

	/** As many as there is room for. The rest comes with the next calls, on top of these. */
	names(room) {
		if (!this.read) return null;
		const whole = !this.base || this.base !== this.wanted.list;
		const now = new Map([...this.rows].map(([key, { chat }]) => [key, JSON.stringify(chat)]));
		const sent = new Map(whole ? [] : this.sent), chats = [], gone = [];
		let partly = false;
		for (const key of sent.keys()) if (!now.has(key)) { if ((room -= bytes(key) + 1) < 0 && gone.length) { partly = true; break; } gone.push(key); }
		for (const key of gone) sent.delete(key);
		for (const [key, { chat }] of this.rows) {
			if (sent.get(key) === now.get(key)) continue;
			if ((room -= bytes(chat) + 1) < 0 && (chats.length || gone.length)) { partly = true; break; }
			chats.push(chat); sent.set(key, now.get(key));
		}
		const away = this.away.slice(0, 20).map((name) => clip(name, 100)), awayNow = JSON.stringify([away, this.more]);
		if (!whole && !chats.length && !gone.length && awayNow === this.sentAway) return null;
		this.sending = { sent, away: awayNow, partly };
		return { base: whole ? null : this.base, chats, gone, away, more: this.more };
	}

	/** What a call brings along, beside a report of `spent` bytes. */
	async bring(spent = 0) {
		this.sending = null; this.carried = 0; this.grew = 0; this.mine = []; this.quiet = false;
		const { show, told } = this.shown.read();
		this.telling = null;
		if (!told) {
			// Chosen anew: Wabi drops everything from before, and only then hears what may be shown now.
			this.telling = { show }; this.show = null; this.rows = new Map(); this.read = false; this.lookedAt = 0; this.unsure(); this.halt();
			return { shown: false, names: null, pages: [] };
		}
		this.show = show;
		if (!show) { this.halt(); return { shown: false, names: null, pages: [] }; }
		if (this.active) await this.look();
		const silent = this.blind ? { silent: true } : {};
		if (!this.active) return { shown: true, ...silent, names: null, pages: [] };
		if (this.skip) { this.skip = false; this.quiet = true; return { shown: true, ...silent, names: null, pages: [] }; }
		let room = Math.min(ROOM * this.part, CALL - spent);
		this.room = room;
		const names = this.wanted.looking ? this.names(Math.min(NAMES, room - 3000)) : null;
		const pages = [], until = Date.now() + READING;
		if (names) room -= bytes(names);
		// Who waited longest is read first: a slow one must not take the time of the others every time.
		const turn = ({ key }) => this.turns.get(key) ?? 0;
		for (const open of this.wanted.open.slice(0, 3).sort((a, b) => turn(a) - turn(b))) {
			const row = this.rows.get(open.key);
			if (!row) { this.now.delete(open.key); continue; } // Not on the list: not read, whoever asks.
			const machine = row.thread.env ?? 'here', left = until - Date.now();
			const read = { over: false };
			let page;
			try {
				// One that was silent a moment ago does not hold up the others.
				if (this.rests.get(machine) > Date.now()) throw new Error('No answer');
				if (left < 1000) continue;
				this.turns.set(open.key, Date.now());
				page = await within(this.page(open, row.thread, room - 1000, !names && !pages.length, read), left);
				this.rests.delete(machine);
			} catch (error) {
				read.over = true;
				if (error instanceof this.SignedOut) throw error;
				const rests = this.rests.get(machine) > Date.now();
				if (!error.refused && !rests && left < READING * 0.75) continue; // The others took the time, that says nothing about this one.
				if (!error.refused && !rests) this.rests.set(machine, Date.now() + REST);
				this.now.delete(open.key);
				const trouble = error.refused ? 'refused' : 'no_answer'; // The app has the words.
				page = trouble === open.trouble && open.before === null ? null : { key: open.key, messages: [], before: open.before, earlier: null, question: open.question, trouble };
			}
			if (page === LATER) continue;
			this.answered.add(open.key);
			if (page) { pages.push(page); room -= bytes(page); }
		}
		// Chosen anew while T3 Code was read: nothing of that goes out. The next call says that it changed.
		const chosen = this.shown.read();
		if (!chosen.told || JSON.stringify(chosen.show) !== JSON.stringify(show)) { this.halt(); this.sending = null; this.mine = []; this.quiet = true; return { shown: true, ...silent, names: null, pages: [] }; }
		const brought = { shown: true, ...silent, names, pages };
		this.carried = bytes(brought);
		return brought;
	}

	async page(open, { threadId, env, projectId }, room, alone, read = { over: false }) {
		const place = { threadId, ...(env ? { environmentId: env } : {}) };
		const forward = open.before === null && open.after !== null;
		let from = open.after, messages = [], thread, earlier = null, writes = null;
		const mine = new Map(); // Written in Wabi: shown there as the person's, without the line for the chat.
		for (let tries = 0; tries < 5; tries++) {
			const got = await this.t3.tool('t3_thread_read', { ...place, maxCharsPerItem: 20_000, limit: PAGE, ...(forward ? { afterPosition: from } : open.before !== null ? { beforePosition: open.before } : {}) });
			if (read.over) return null; // Nobody waits for it any more, and things may have changed.
			({ thread } = got);
			if (thread.projectId !== undefined && thread.projectId !== projectId) { this.now.delete(open.key); return null; } // Moved: the next list says whether it may be shown.
			const items = [...got.items].sort((a, b) => a.position - b.position);
			// Up to the first one that is still being written: what comes after it follows when it is whole.
			const half = items.findIndex((item) => !written(item) && item.runId === thread.activeRunId);
			writes = items[half] ?? null;
			messages = items.slice(0, half < 0 ? undefined : half).filter((item) => ['user_message', 'assistant_message'].includes(item.type) && item.text?.trim()).map((item) => {
				const own = item.type === 'user_message' && item.messageId ? this.own?.(item, open.key) : null, line = own ? head(own.by, own.number) : '';
				if (own) mine.set(item.position, own.number);
				return {
					position: item.position, who: item.type === 'assistant_message' ? 'ai' : item.createdBy === 'user' ? 'person' : 'other',
					text: clip((!own ? item.text : item.text.startsWith(line) ? item.text.slice(line.length) : item.text.replaceAll(` ${stamp(own.by, own.number)}`, '')).trim(), 20_000), cut: !!item.textTruncated, atMillis: Date.parse(item.updatedAt) || 0,
				};
			});
			if (!forward) earlier = got.earlierPosition != null;
			if (messages.length || half >= 0 || !forward || !got.hasMore || got.nextPosition == null) break;
			from = got.nextPosition;
		}
		const asked = thread.pendingRequestCount ? await this.asks(place) : null, question = asked?.text ?? null;
		if (read.over) return null;
		if (asked && (question !== open.question || (asked.form?.id ?? null) !== open.form)) {
			// It can have moved to another project while its question was read.
			const { thread } = await this.t3.tool('t3_thread_read', { ...place, limit: 1, maxCharsPerItem: 1 });
			if (read.over) return null;
			if (thread.projectId !== undefined && thread.projectId !== projectId) { this.now.delete(open.key); this.forms.delete(open.key); return null; }
		}
		if (asked?.form) this.forms.set(open.key, asked.form); else this.forms.delete(open.key);
		if (question) room -= bytes(question);
		if (room < 0 && !alone) return LATER;
		// The newest of a first page, the oldest of what is new: the rest comes with the next report.
		const kept = [];
		for (const message of forward ? messages : [...messages].reverse()) {
			const size = bytes(message) + 1;
			if (size > room) {
				if (kept.length) { if (!forward) earlier = true; break; }
				if (!alone) return LATER; // A call of its own has room for it.
				message.cut = true;
				while (message.text && bytes(message) + 1 > room) message.text = clip(message.text, Math.floor(message.text.length * Math.min(0.9, room / bytes(message))));
			}
			kept.push(message); room -= size;
		}
		if (open.before === null) this.grow(open.key, place, thread, forward && kept.length < messages.length ? null : writes);
		for (const { position } of kept) if (mine.has(position)) this.mine.push({ key: open.key, position, number: mine.get(position) });
		if (!kept.length && question === open.question && !open.trouble && earlier === null) return null;
		return { key: open.key, messages: forward ? kept : kept.reverse(), before: open.before, earlier, question, trouble: null };
	}
	/** T3 Code gives an answer out while it is written, in whole paragraphs or not at all, as the person set it there. */
	grow(key, place, thread, item) {
		if (!this.grows) return;
		const text = item?.type === 'assistant_message' ? clip(item.text, 20_000).trim() : '';
		const works = !!thread.activeRunId && !thread.pendingRequestCount;
		const doing = !works ? null : text ? 'writing' : this.act(key, place, thread);
		if (!works || text) this.acts.delete(key);
		if (text && text !== this.now.get(key)?.text) this.grewAt = Date.now();
		if (text || doing) this.now.set(key, { position: text ? item.position : null, text, doing }); else this.now.delete(key);
	}
	/** What it did when T3 Code was last asked. Asked again beside the round: nothing waits for it. */
	act(key, place, { projectId }) {
		const act = this.acts.get(key) ?? { doing: 'thinking', asking: false };
		this.acts.set(key, act);
		if (!act.asking) {
			act.asking = true;
			within(this.t3.tool('t3_thread_read', { ...place, view: 'activity', limit: 1, maxCharsPerItem: 1 }), READING).then(({ items, thread }) => {
				// It may have moved to another project just now.
				act.doing = thread?.projectId === projectId && items[0] && !written(items[0]) ? NOW[items[0].type] ?? 'thinking' : 'thinking';
			}).catch(() => undefined).finally(() => { act.asking = false; });
		}
		return act.doing;
	}
	/** For one call: only what Wabi does not have yet, and as much as there is room for. The rest comes with the next ones. */
	growing(most) {
		this.giving = new Map(); this.grew = 0;
		if (!this.grows) return {};
		if (this.quiet) { this.giving = new Map(this.gave); return { quiet: true }; } // Says nothing about it: what Wabi shows stays.
		let room = Math.min(most, ROOM * Math.min(this.part, this.bit) - this.carried);
		const growing = (this.wanted?.open ?? []).flatMap(({ key }) => {
			const now = this.now.get(key), had = this.gave.get(key);
			if (!now || !this.rows.has(key)) return [];
			const on = had && had.position === now.position && now.text.startsWith(had.text) ? had.text : '';
			let more = now.text.slice(on.length);
			while (more && bytes(more) > room) more = room < 100 ? '' : clip(more, Math.floor(more.length * Math.min(0.9, room / bytes(more))));
			room -= bytes(more);
			// Written anew, and no room for any of it: the old words stand until there is.
			const gets = !more && now.text && !on && had ? had : { position: now.position, text: on + more };
			this.giving.set(key, gets);
			const from = gets === had ? had.text : on;
			return [{ key, position: gets.position, from: size(from), after: mark(from), text: more, doing: now.doing }];
		});
		this.grew = bytes(growing);
		return { growing };
	}
	async asks(place) {
		const { requestIds } = await this.t3.tool('t3_pending_request', { action: 'list', ...place });
		if (!requestIds.length) return { text: '?permission' }; // The app has the words.
		const { questions } = await this.t3.tool('t3_pending_request', { action: 'read', ...place, requestId: requestIds[0] });
		const text = clip(questions.map((question) => [question.question, ...(question.options ?? []).map((option, n) => `${n + 1}. ${option.label}`)].join('\n')).join('\n\n'), 8000) || '?elsewhere';
		return { text, form: answerable(requestIds[0], questions) };
	}

	/** What Wabi answered to it. An older Wabi says nothing about chats. */
	took(answer, missing) {
		// An older Wabi says nothing about it, and gets nothing. Of those it names it lacks the beginning.
		this.grows = Array.isArray(missing);
		this.gave = new Map([...this.giving].filter(([key]) => this.grows && !missing.includes(key)));
		for (const key of this.now.keys()) if (!answer?.open?.some((open) => open.key === key)) this.now.delete(key);
		// The line took a big one: more again next time.
		if (this.carried + this.grew > this.room / 2) this.part = Math.min(1, this.part * 2);
		if (this.carried + this.grew > ROOM * this.bit / 2) this.bit = Math.min(1, this.bit * 2);
		if (answer?.error) { if (this.refusal !== answer.error) this.log('Wabi does not take the chats:', answer.error); this.refusal = answer.error; this.refused(); this.restUntil = Date.now() + 60_000; return; }
		this.refusal = null;
		if (answer && this.telling) {
			// Unless the person chose once more in the meantime.
			const { show, told } = this.shown.read();
			if (!told && JSON.stringify(show) === JSON.stringify(this.telling.show)) this.shown.write(show, true);
		}
		this.wanted = answer ?? null;
		for (const key of this.answered) if (!answer?.open.some((open) => open.key === key)) this.answered.delete(key);
		if (!answer?.list) this.unsure();
		else if (this.sending) { this.base = answer.list; this.sent = this.sending.sent; this.sentAway = this.sending.away; this.partly = this.sending.partly; }
		else if (this.base !== answer.list) this.unsure();
	}
}

/** The question at setup and the `show` command. */
export async function chooseShown(shown, t3, SignedOut, ask) {
	const projects = (await t3.tool('t3_project_list')).projects.filter((project) => !project.archivedAt && !project.deletedAt).map((project) => ({ id: project.id, title: project.title }));
	for (const link of await within(links(t3), 15_000).catch((error) => { if (error instanceof SignedOut) throw error; return []; })) {
		if (link.status !== 'reachable') continue;
		const there = await within(t3.tool('t3_project_list', { environmentId: link.environmentId }), 8000).catch((error) => { if (error instanceof SignedOut) throw error; return null; });
		projects.push(...(there?.projects ?? []).filter((project) => !project.archivedAt && !project.deletedAt).map((project) => ({ id: project.id, title: project.title, env: link.environmentId, on: plain(link.label) })));
	}
	console.log('\nWabi can show you your T3 Code chats in your DMs, to read. Nobody else there sees them, and no AI. Names and the chat you have open go through the Wabi server without being saved; whoever runs that server could read along. The same choice holds for !chats and !open in your private chat, and what you open there stays in that chat.');
	projects.forEach((project, n) => console.log(`${n + 1}. ${project.title}${project.on ? `  (on ${project.on})` : ''}`));
	const choose = async (question, usual) => {
		for (;;) {
			const answer = (await ask(question)).trim().toLowerCase() || usual;
			if (answer === 'all') return 'all';
			if (answer === 'none') return null;
			const picked = [...new Set(answer.split(',').map((n) => projects[Number(n) - 1]))];
			if (!picked.includes(undefined)) return picked;
			console.log('There is no such number.');
		}
	};
	const show = await choose('Which projects? Enter for all, numbers with commas, or "none": ', 'all');
	let into = null;
	if (show) {
		console.log('\nYou can also write into these chats from Wabi. That is an order to the AI there, so whoever gets into your Wabi account, or runs that server, could give it one too. What you write stays in the memory of the server for a day at most, where your own AIs can look it up.');
		into = await choose('Which projects may you write to? Enter for none, "all" for all that are shown, or numbers with commas: ', 'none');
		// Only out of those that are shown.
		if (Array.isArray(into)) into = into.filter((project) => shows(show, { projectId: project.id, env: project.env }));
		if (!into?.length) into = null;
	}
	shown.write(show, false, into);
	console.log(show === 'all' ? 'Wabi may show all of them, new projects too.' : show ? `Wabi may show: ${show.map((project) => project.title).join(', ')}` : 'Wabi shows none of them.');
	if (show) console.log(into === 'all' ? 'You can write into all of these from Wabi.' : into ? `You can write from Wabi into: ${into.map((project) => project.title).join(', ')}` : 'You cannot write into them from Wabi.');
}
