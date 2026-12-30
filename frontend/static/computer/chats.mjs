// The T3 Code chats of this computer, for its owner's eyes in Wabi: the names while they look at
// the list, and the text of a chat while they have it open. Reads only, and never for an AI.
// Which projects may be shown is decided here, on this computer.
import { webLink } from './dispatch.mjs';

const LOOK = 8000; // Between two looks at the list while somebody has it open.
const MOST = 250;
const ROOM = 90_000; // Characters of JSON for the texts of one report; Wabi takes 150,000 with the names.
const PAGE = 30;

export const RUNNING = new Set(['preparing', 'queued', 'starting', 'running']);
/** T3 Code hands out a message while it is still being written, and marks it. */
export const written = (item) => !['pending', 'running', 'waiting'].includes(item.status);
export const within = (work, most) => { let timer; return Promise.race([work, new Promise((_, no) => { timer = setTimeout(() => no(new Error('No answer in time')), most); })]).finally(() => clearTimeout(timer)); };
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
	const all = await of(null), away = [];
	for (const link of await within(links(t3), 15_000)) {
		try {
			if (link.status !== 'reachable') throw new Error(link.status);
			all.push(...(await within(of(link.environmentId), 8000)).map((thread) => ({ ...thread, env: link.environmentId, on: plain(link.label) })));
		} catch (error) {
			if (error instanceof SignedOut) throw error;
			away.push(plain(link.label));
		}
	}
	return { away, threads: all.filter((thread) => thread.relationshipToParent !== 'subagent' && !thread.movedTo && (thread.waitingForInput || !(thread.settledAt || thread.snoozedUntil))) };
}
export const rank = (thread) => thread.waitingForInput ? 0 : RUNNING.has(thread.status) || thread.status === 'waiting' ? 1 : 2;
export const newestFirst = (a, b) => rank(a) - rank(b) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const doing = (thread) => thread.waitingForInput ? 'asks' : RUNNING.has(thread.status) ? 'working' : thread.status === 'waiting' ? 'background' : thread.status === 'failed' ? 'failed' : 'finished';
/** Whether the person chose this project on this computer. A project of the same number on another machine is another one. */
export const shows = (show, thread) => show === 'all' || (Array.isArray(show) && show.some((project) => project.id === thread.projectId && (project.env ?? null) === (thread.env ?? null)));

export class Reader {
	constructor({ state, t3, log, SignedOut }) {
		Object.assign(this, { state, t3, log, SignedOut });
		this.rows = new Map(); this.away = []; this.lookedAt = 0; this.wanted = null; this.answered = new Set(); this.unsure();
	}
	/** Nobody knows what arrived: the next names are a whole list again. */
	unsure() { this.base = null; this.sent = new Map(); this.sentAway = null; }
	get active() { return !!this.wanted?.looking || !!this.wanted?.open.length; }
	/** Somebody looks at an empty page. */
	get due() { return this.active && !this.blind && !!this.state.show && (!this.base || this.wanted.open.some((open) => !this.answered.has(open.key) || open.before !== null)); }

	async look() {
		if (!this.looking && Date.now() - this.lookedAt >= LOOK) {
			this.lookedAt = Date.now();
			// Beside the round, not in it: a machine that is slow to answer must not hold up orders.
			this.looking = everyChat(this.t3, this.SignedOut, { projects: true }).then(({ threads, away }) => {
				this.away = away;
				this.rows = new Map(threads.filter((thread) => shows(this.state.show, thread)).sort(newestFirst).slice(0, MOST).map((thread) => {
					const key = `${thread.env ?? 'here'}|${thread.threadId}`;
					// What works changes all the time, and the page says "now" for it anyway.
					const step = rank(thread) === 1 ? 600_000 : 60_000;
					return [key, { thread, chat: { key, title: plain(thread.title).slice(0, 200) || 'Chat', project: plain(thread.project).slice(0, 200), machine: thread.on?.slice(0, 100) ?? null, doing: doing(thread), model: String(thread.model ?? '').slice(0, 100), by: String(thread.providerInstanceId ?? '').slice(0, 40), link: webLink(thread.link, thread.threadId), updatedAtMillis: Math.floor((Date.parse(thread.updatedAt) || 0) / step) * step } }];
				}));
				this.read = true; this.blind = false;
			}).catch((error) => {
				if (error instanceof this.SignedOut) this.ended = error;
				else if (!this.blind) { this.blind = true; this.log('The chats of T3 Code cannot be read:', error.message); }
			}).finally(() => { this.looking = null; });
		}
		if (this.looking) await Promise.race([this.looking, new Promise((done) => { setTimeout(done, 1500); })]);
		if (this.ended) { const { ended } = this; this.ended = null; throw ended; }
	}

	names() {
		if (!this.read) return null;
		const whole = !this.base || this.base !== this.wanted.list;
		const now = new Map([...this.rows].map(([key, { chat }]) => [key, JSON.stringify(chat)]));
		const chats = [...this.rows].filter(([key]) => whole || this.sent.get(key) !== now.get(key)).map(([, { chat }]) => chat);
		const gone = whole ? [] : [...this.sent.keys()].filter((key) => !now.has(key));
		const away = this.away.slice(0, 20), awayNow = JSON.stringify(away);
		if (!whole && !chats.length && !gone.length && awayNow === this.sentAway) return null;
		this.sending = { sent: now, away: awayNow };
		return { base: whole ? null : this.base, chats, gone, away };
	}

	/** What a report brings along. */
	async bring() {
		this.sending = null;
		if (!this.state.show) return { shown: false, names: null, pages: [] };
		if (!this.active) return { shown: true, names: null, pages: [] };
		await this.look();
		const names = this.wanted.looking ? this.names() : null, pages = [];
		let room = ROOM - (names ? JSON.stringify(names).length / 2 : 0);
		for (const open of this.wanted.open.slice(0, 3)) {
			const row = this.rows.get(open.key);
			if (!row) continue; // Not on the list: not read, whoever asks.
			let page;
			try { page = await within(this.page(open, row.thread, room), 8000); } catch (error) {
				if (error instanceof this.SignedOut) throw error;
				const trouble = error.refused ? `T3 Code did not give this chat: ${error.message.slice(0, 300)}` : `${row.thread.on ?? 'T3 Code'} does not answer.`;
				page = trouble === open.trouble ? null : { key: open.key, messages: [], earlier: null, question: open.question, trouble };
			}
			this.answered.add(open.key);
			if (page) { pages.push(page); room -= JSON.stringify(page).length; }
		}
		return { shown: true, names, pages };
	}

	async page(open, { threadId, env }, room) {
		const place = { threadId, ...(env ? { environmentId: env } : {}) };
		const forward = open.before === null && open.after !== null;
		let from = open.after, messages = [], thread, earlier = null;
		for (let tries = 0; tries < 5; tries++) {
			const got = await this.t3.tool('t3_thread_read', { ...place, maxCharsPerItem: 20_000, limit: PAGE, ...(forward ? { afterPosition: from } : open.before !== null ? { beforePosition: open.before } : {}) });
			({ thread } = got);
			const items = [...got.items].sort((a, b) => a.position - b.position);
			// Up to the first one that is still being written: what comes after it follows when it is whole.
			const half = items.findIndex((item) => !written(item) && item.runId === thread.activeRunId);
			messages = items.slice(0, half < 0 ? undefined : half).filter((item) => ['user_message', 'assistant_message'].includes(item.type) && item.text?.trim()).map((item) => ({
				position: item.position, who: item.type === 'assistant_message' ? 'ai' : item.createdBy === 'user' ? 'person' : 'other',
				text: item.text.trim(), cut: !!item.textTruncated, atMillis: Date.parse(item.updatedAt) || 0,
			}));
			if (!forward) earlier = got.earlierPosition != null;
			if (messages.length || half >= 0 || !forward || !got.hasMore || got.nextPosition == null) break;
			from = got.nextPosition;
		}
		// The newest of a first page, the oldest of what is new: the rest comes with the next report.
		const kept = [];
		for (const message of forward ? messages : [...messages].reverse()) {
			const size = JSON.stringify(message).length;
			if (kept.length && size > room) { if (!forward) earlier = true; break; }
			kept.push(message); room -= size;
		}
		const question = thread.pendingRequestCount ? await this.asks(place) : null;
		if (!kept.length && question === open.question && !open.trouble && earlier === null) return null;
		return { key: open.key, messages: forward ? kept : kept.reverse(), earlier, question, trouble: null };
	}
	async asks(place) {
		const { requestIds } = await this.t3.tool('t3_pending_request', { action: 'list', ...place });
		if (!requestIds.length) return 'It asks for permission to do something.';
		const { questions } = await this.t3.tool('t3_pending_request', { action: 'read', ...place, requestId: requestIds[0] });
		return questions.map((question) => [question.question, ...(question.options ?? []).map((option, n) => `${n + 1}. ${option.label}`)].join('\n')).join('\n\n').slice(0, 8000) || 'It asks something that only T3 Code can show.';
	}

	/** What Wabi answered to it. An older Wabi says nothing about chats. */
	took(answer) {
		if (answer?.error) { if (this.refusal !== answer.error) this.log('Wabi does not take the chats:', answer.error); this.refusal = answer.error; this.unsure(); return; }
		this.refusal = null;
		this.wanted = answer ?? null;
		for (const key of this.answered) if (!answer?.open.some((open) => open.key === key)) this.answered.delete(key);
		if (!answer?.list) this.unsure();
		else if (this.sending) { this.base = answer.list; this.sent = this.sending.sent; this.sentAway = this.sending.away; }
		else if (this.base !== answer.list) this.unsure();
	}
}

/** The question at setup and the `show` command. */
export async function chooseShown(state, t3, SignedOut, ask, save) {
	const projects = (await t3.tool('t3_project_list')).projects.filter((project) => !project.archivedAt && !project.deletedAt).map((project) => ({ id: project.id, title: project.title }));
	for (const link of await within(links(t3), 15_000).catch((error) => { if (error instanceof SignedOut) throw error; return []; })) {
		if (link.status !== 'reachable') continue;
		const there = await within(t3.tool('t3_project_list', { environmentId: link.environmentId }), 8000).catch((error) => { if (error instanceof SignedOut) throw error; return null; });
		projects.push(...(there?.projects ?? []).filter((project) => !project.archivedAt && !project.deletedAt).map((project) => ({ id: project.id, title: project.title, env: link.environmentId, on: plain(link.label) })));
	}
	console.log('\nWabi can show you your T3 Code chats in your DMs, to read. Nobody else there sees them, and no AI. Names and the chat you have open go through the Wabi server without being saved; whoever runs that server could read along.');
	projects.forEach((project, n) => console.log(`${n + 1}. ${project.title}${project.on ? `  (on ${project.on})` : ''}`));
	for (;;) {
		const answer = (await ask('Which projects? Enter for all, numbers with commas, or "none": ')).trim().toLowerCase();
		const picked = [...new Set(answer.split(',').map((n) => projects[Number(n) - 1]))];
		if (!answer || answer === 'all') state.show = 'all';
		else if (answer === 'none') state.show = null;
		else if (picked.includes(undefined)) { console.log('There is no such number.'); continue; }
		else state.show = picked;
		break;
	}
	save(state);
	console.log(state.show === 'all' ? 'Wabi may show all of them, new projects too.' : state.show ? `Wabi may show: ${state.show.map((project) => project.title).join(', ')}` : 'Wabi shows none of them.');
}
