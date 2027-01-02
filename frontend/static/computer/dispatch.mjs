// Orders from the owner's dispatcher AI in Wabi to named GPT sessions in T3 Code, and how
// much of each AI subscription is left. Part of the bridge's own loop, not a second watcher.
// What is allowed is decided here, on this computer: which AI may ask, and which folders.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { Reader } from './chats.mjs';
import { Writer } from './words.mjs';

const LOOK = 20_000; // Between two looks at T3 Code's list of sessions.
const GIVE_UP = 5 * 60_000; // T3 Code does not answer for this long: say so instead of waiting.
const RESULT = 3000;
const LOW = 10; // Percent left at which the owner is told.
const OVER = new Set(['completed', 'failed', 'cancelled', 'canceled', 'interrupted', 'stopped', 'rolled_back', 'idle']);
const segment = (text) => encodeURIComponent(text).replace(/[.!~*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** A thread's web address. T3 Code gives it to programs like this one; to its own agents it gives a t3-thread: link. */
export function webLink(link, thread) {
	if (link?.startsWith('https://')) return link;
	const environment = link?.match(/t3-thread:\/\/v2\/([^/)]+)\//)?.[1];
	return environment ? `https://app.t3.codes/threads/${segment(environment)}/${segment(thread)}` : 'https://app.t3.codes/';
}
const clock = (at) => new Date(at).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', ...(Math.abs(at - Date.now()) > 72_000_000 ? { day: 'numeric', month: 'short' } : {}) }); // A weekday alone could mean a week from now.
const real = (path) => { try { return realpathSync(path); } catch { return null; } };

// ── Limits ──────────────────────────────────────────────────────────────────
/** What T3 Code last heard from each provider. Its own files, so anything unexpected is left out. */
export function readLimits(folder = join(process.env.T3CODE_HOME || join(homedir(), '.t3'), 'caches')) {
	const found = [];
	let names = [];
	try { names = readdirSync(folder); } catch { return found; }
	for (const name of names) {
		const provider = name.match(/^([A-Za-z0-9_-]{1,40})\.json$/)?.[1];
		if (!provider) continue;
		try {
			const { usageLimits: limits, enabled } = JSON.parse(readFileSync(join(folder, name), 'utf8'));
			const checkedAtMillis = Date.parse(limits?.checkedAt);
			if (enabled === false || !Number.isFinite(checkedAtMillis) || !Array.isArray(limits.windows)) continue;
			const windows = limits.windows.filter((w) => /^[A-Za-z0-9_-]{1,40}$/.test(w.id) && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 1000).slice(0, 10).map((w) => ({
				id: w.id, windowMinutes: Number.isInteger(w.windowDurationMins) && w.windowDurationMins > 0 ? w.windowDurationMins : null,
				usedPercent: w.usedPercent, resetsAtMillis: Number.isFinite(Date.parse(w.resetsAt)) ? Date.parse(w.resetsAt) : null,
			}));
			if (windows.length) found.push({ provider, checkedAtMillis, windows });
		} catch { /* half-written or changed; next time */ }
	}
	return found.slice(0, 20);
}
const span = (w) => w.windowMinutes === 300 ? '5 hours' : w.windowMinutes === 10080 ? 'week' : w.windowMinutes ? `${Math.round(w.windowMinutes / 60)} hours` : w.id;
const label = (w) => /^(primary|secondary|five_hour|seven_day)$/.test(w.id) ? span(w) : `${span(w)}, ${w.id.replace(/^seven_day_/, '')}`;
const live = (w) => !(w.resetsAtMillis <= Date.now()) || w.resetsAtMillis === null;
const left = (w) => Math.max(0, Math.round(100 - w.usedPercent));
/** GPT sessions use the Codex subscription. A dispatcher that runs in ChatGPT has another one, which is not seen here. */
const pool = (provider) => ({ codex: 'Codex (the GPT sessions)', claudeAgent: 'Claude' })[provider] ?? provider;
export function limitsText(limits) {
	if (!limits.length) return 'T3 Code has no limits to show at the moment.';
	return limits.map((l) => `${pool(l.provider)} (seen ${clock(l.checkedAtMillis)})\n${l.windows.map((w) => `• ${label(w)}: ${live(w) ? `${left(w)}% left${w.resetsAtMillis ? `, starts anew ${clock(w.resetsAtMillis)}` : ''}` : 'started anew since'}`).join('\n')}`).join('\n\n');
}
/** The window that is used up, of those that count for every model of this provider. */
const spent = (limits, provider) => limits.find((l) => l.provider === provider)?.windows.filter((w) => /^(primary|secondary)$/.test(w.id) && live(w) && w.usedPercent >= 100).sort((a, b) => (b.resetsAtMillis ?? 0) - (a.resetsAtMillis ?? 0))[0];

// ── Effort ──────────────────────────────────────────────────────────────────
/** The option of a model that is about effort. */
export const effortIn = (model) => model?.options?.find((option) => ['low', 'medium', 'high'].every((level) => option.values?.includes(level))) ?? null;
/** How hard this model can be told to think: the name its provider has for that, and the levels. */
export async function effortOf(t3, { instanceId, model }, place = {}) {
	const { providers } = await t3.tool('orchestrator_capabilities', { search: model, ...place });
	return effortIn(providers.find((p) => p.providerInstanceId === instanceId)?.models?.find((m) => m.id === model));
}
/** T3 Code lists the options of a model as pairs, and takes them as one object that replaces all of them. */
export const asObject = (options) => Array.isArray(options) ? Object.fromEntries(options.map((option) => [option.id, option.value])) : options ?? {};
export const withEffort = (selection, option, level) => ({ instanceId: selection.instanceId, model: selection.model, options: { ...asObject(selection.options), [option.id]: level } });
/** The effort a selection asks for, or the model's own. */
export const effortNow = (selection, option) => option && (asObject(selection.options)[option.id] ?? option.default ?? null);
/** Changes it for a thread, from its next turn on. */
export async function setEffort(t3, threadId, level, place = {}) {
	const { modelSelection } = await t3.tool('t3_thread_configure', { threadId, ...place });
	const option = await effortOf(t3, modelSelection, place);
	if (!option?.values.includes(level)) return { option };
	if (effortNow(modelSelection, option) !== level) await t3.tool('t3_thread_configure', { threadId, ...place, modelSelection: withEffort(modelSelection, option, level) });
	return { option, set: true };
}

// ── Orders ──────────────────────────────────────────────────────────────────
/** The last answer of one run, or its error. */
export async function lastWords(t3, threadId, run, after) {
	const said = [], errors = [];
	for (;;) {
		const page = await t3.tool('t3_thread_read', { threadId, view: 'activity', afterPosition: after, limit: 100, maxCharsPerItem: 20_000 });
		for (const item of page.items) {
			if (item.runId !== run || !item.text?.trim()) continue;
			if (item.type === 'assistant_message') said.push(item.text);
			if (item.type === 'error') errors.push(item.text);
		}
		after = page.nextPosition ?? after;
		if (!page.hasMore || page.nextPosition == null) return { said: said.at(-1), error: errors.at(-1) };
	}
}

/** What a computer does before its owner names an AI: it says what is left, and takes no orders. */
export const noOrders = (old = {}) => ({ jobs: old.jobs ?? [], told: old.told ?? [], computerId: old.computerId ?? randomUUID(), from: [], folders: [], model: null });

export class Desk {
	constructor({ state, wabi, t3, save, say, log, SignedOut, limits = readLimits, shown = { read: () => ({ show: null, told: true }) } }) {
		Object.assign(this, { state, wabi, t3, save: () => save(state), say, log, SignedOut, limits });
		state.dispatch.jobs ??= [];
		state.dispatch.told ??= [];
		this.reader = new Reader({ shown, t3, log, SignedOut });
		this.writer = new Writer({ reader: this.reader, shown, t3, log, state, save: this.save, SignedOut });
		this.updates = []; this.projects = []; this.sessions = []; this.lookedAt = 0;
	}
	get set() { return this.state.dispatch; }

	/** The approved entry for a project, while its folder is still the one that was approved. */
	folder(projectId, root) {
		const found = this.set.folders.find((f) => f.projectId === projectId);
		return found && (root === undefined || root === found.root) && real(found.root) === found.real ? found : null;
	}
	inside(path) { const at = real(path); return !!at && this.set.folders.some((f) => at === f.real || at.startsWith(f.real + sep)); }

	async look() {
		if (Date.now() - this.lookedAt < LOOK) return;
		this.lookedAt = Date.now();
		const { providers } = this.known ? { providers: null } : await this.t3.tool('orchestrator_capabilities');
		if (providers) this.known = new Set(providers.filter((p) => p.driverKind === 'codex').map((p) => p.providerInstanceId));
		const { projects } = await this.t3.tool('t3_project_list');
		this.projects = projects.filter((p) => !p.archivedAt && !p.deletedAt && this.folder(p.id, p.workspaceRoot)).map((p) => ({ projectId: p.id, title: p.title }));
		const approved = new Set(this.projects.map((p) => p.projectId));
		const { threads } = await this.t3.tool('t3_thread_list', { allProjects: true, includeSubagents: false, limit: 100 });
		this.sessions = threads.filter((t) => this.known.has(t.providerInstanceId) && !t.parentThreadId && !t.readOnly && approved.has(t.projectId)).map((t) => ({
			sessionId: t.threadId, title: t.title, projectId: t.projectId, status: t.status, model: t.model, link: webLink(t.link, t.threadId),
			waitingForPerson: !!t.waitingForInput, updatedAt: t.updatedAt,
		}));
	}

	async round() {
		try { await this.look(); } catch (error) {
			if (error instanceof this.SignedOut) throw error;
			Object.assign(this, { projects: [], sessions: [] });
			if (!this.blind) this.log('T3 Code cannot be read:', error.message);
			this.blind = true;
		}
		if (this.sessions.length || this.projects.length) this.blind = false;
		const limits = this.limits();
		this.warn(limits);
		const sent = this.updates.slice(0, 50);
		const report = { computerId: this.set.computerId, projects: this.projects.slice(0, 50), sessions: this.sessions.slice(0, 100), limits, updates: sent };
		const spent = Buffer.byteLength(JSON.stringify(report)), brought = await this.reader.bring(spent);
		let requests, chats, words, growing;
		try {
			({ requests, chats, words, growing } = await this.wabi.tool('sync_computer', { report, chats: brought, words: this.writer.bring(250_000 - spent - this.reader.carried) }));
		} catch (error) {
			if (!error.refused) { this.reader.lost(); throw error; }
			this.reader.refused();
			// An older Wabi, or bots are paused. The private chat goes on.
			if (this.refusal !== error.message) this.log('Wabi does not take reports:', error.message);
			this.refusal = error.message;
			requests = [];
			return this.follow(limits);
		}
		this.reader.took(chats, growing);
		this.writer.took(words);
		this.refusal = null;
		this.updates.splice(0, sent.length);
		for (const request of requests) {
			const old = this.set.jobs.find((job) => job.id === request.requestId);
			if (old) { this.tell(old); continue; }
			// Written down first; T3 Code knows the id again if this computer stops halfway.
			this.set.jobs.push({ id: request.requestId, stage: 'new', at: Date.now(), request, posts: [] });
			this.save();
		}
		await this.writer.send();
		await this.follow(limits);
	}

	/** A warning in the private chat: once for each window, and once more when it is empty. */
	warn(limits) {
		for (const l of limits) for (const w of l.windows) {
			if (!live(w) || left(w) > LOW) continue;
			const key = `${l.provider}:${w.id}:${Math.round((w.resetsAtMillis ?? 0) / 600_000)}:${left(w) ? 'low' : 'empty'}`;
			if (this.set.told.includes(key)) continue;
			this.set.told = [...this.set.told, key].slice(-100);
			this.say(`${pool(l.provider)} has ${left(w)}% left for this window (${label(w)})${w.resetsAtMillis ? `. It starts anew ${clock(w.resetsAtMillis)}` : ''}.`);
		}
	}

	tell(job, text = job.text ?? '') {
		job.text = text;
		const stage = job.stage === 'new' ? 'working' : job.stage;
		this.updates.push({ requestId: job.id, stage, sessionId: job.thread ?? null, link: job.link ?? null, text: text.slice(0, 4000) });
	}
	/** `kind` makes one post out of two tries. */
	post(job, kind, head, text) {
		const words = text.length > RESULT ? `${text.slice(0, RESULT).replace(/[\uD800-\uDBFF]$/, '')}\n… The rest is in T3 Code.` : text;
		const name = (job.title ?? 'T3 Code').replace(/[[\]\\\n]/g, ' ');
		// A name with an @ in an answer would call another AI into the thread.
		const quiet = words.replace(/@(?=[\p{L}\p{N}_])/gu, '@\u200b');
		job.posts.push({ mark: `Order ${job.id.slice(0, 8)}, ${kind}`, body: `**${head}**${job.link ? ` · [${name}](${job.link})` : ''}\n\n${quiet}\n\nOrder ${job.id.slice(0, 8)}, ${kind}` });
	}
	end(job, stage, head, text) {
		Object.assign(job, { stage, over: true });
		this.tell(job, text);
		this.post(job, stage, head, text);
		this.save();
	}

	async follow(limits) {
		for (const job of this.set.jobs) {
			try {
				if (job.stage === 'new') await this.start(job, limits);
				else if (!job.over) await this.watch(job);
			} catch (error) {
				if (error instanceof this.SignedOut) throw error;
				if (error.refused) this.end(job, job.run ? 'failed' : 'refused', job.run ? 'Lost track' : 'Not sent', `T3 Code said: ${error.message.slice(0, 600)}`);
				else if (!job.run && Date.now() - job.at > GIVE_UP) this.end(job, 'failed', 'Not certain', 'T3 Code did not answer, so I do not know if the order arrived. Please look there before asking again.');
				else this.log('An order waits:', error.message);
			}
			await this.deliver(job);
		}
		const kept = this.set.jobs.filter((job) => !job.over || job.posts.length || Date.now() - job.at < 86_400_000);
		if (kept.length !== this.set.jobs.length) { this.set.jobs = kept; this.save(); }
	}

	async start(job, limits) {
		const { request } = job;
		let started = [];
		const no = (text) => this.end(job, 'refused', 'Not sent', text);
		// By account: a name can change hands, and several AIs can share an app.
		if (!Number.isInteger(request.askedById) || !this.set.from.some((ai) => ai.id === request.askedById)) return no(`This computer takes no orders from ${request.askedBy}.`);
		const message = [
			`An order from the owner, passed on by ${request.askedBy} from Wabi.`,
			`What the owner wrote:\n${request.origin.postText.split('\n').map((line) => `> ${line}`).join('\n')}`,
			`What ${request.askedBy} asks you to do for it:\n${request.instructions}`,
			'End with a short summary of the outcome. If something blocks you, stop and say exactly what.',
		].join('\n\n');
		if (!this.known) throw new Error('T3 Code has not said yet which sessions are GPT');
		const known = await this.t3.tool('t3_project_list');
		const allowed = (id) => { const p = known.projects.find((project) => project.id === id && !project.archivedAt && !project.deletedAt); return p && this.folder(id, p.workspaceRoot); };
		if (request.kind === 'send') {
			const { thread, items } = await this.t3.tool('t3_thread_read', { threadId: request.sessionId, limit: 1 });
			Object.assign(job, { thread: thread.threadId, title: thread.title, link: webLink(thread.link, thread.threadId) });
			if (!this.known.has(thread.providerInstanceId) || thread.parentThreadId) return no('This is not a GPT session of its own.');
			if (!allowed(thread.projectId) || (thread.worktreePath && !this.inside(thread.worktreePath))) return no('This session works in a folder that is not approved on this computer.');
			const empty = spent(limits, thread.providerInstanceId);
			if (empty) return no(this.empty(empty));
			// The order goes on when this fails: the post below says so.
			const set = request.effort && await setEffort(this.t3, request.sessionId, request.effort).catch((error) => { if (error.refused) return {}; throw error; });
			const sent = await this.t3.tool('t3_thread_send', { threadId: request.sessionId, message, mode: 'queue', clientRequestId: `wabi-${job.id}` });
			Object.assign(job, { run: sent.runId, after: items[0]?.position ?? -1 });
			started = [thread.activeRunId ? 'It is still busy with something else; this comes next.' : '', this.why(request, set?.set)];
		} else if (request.kind === 'start') {
			if (!allowed(request.projectId)) return no('This project is not approved on this computer.');
			const empty = spent(limits, this.set.model.instanceId);
			if (empty) return no(this.empty(empty));
			const option = request.effort && await effortOf(this.t3, this.set.model).catch((error) => { if (error.refused) return null; throw error; });
			const fits = !!option?.values.includes(request.effort);
			const modelSelection = fits ? withEffort(this.set.model, option, request.effort) : this.set.model;
			const made = await this.t3.tool('t3_thread_launch', { projectId: request.projectId, title: request.title, runtimeMode: 'approval-required', modelSelection, message, clientRequestId: `wabi-${job.id}` });
			const { thread } = await this.t3.tool('t3_thread_read', { threadId: made.threadId, limit: 1 });
			Object.assign(job, { thread: made.threadId, run: made.runId ?? thread.latestRunId, after: -1, title: request.title, link: webLink(thread.link, made.threadId) });
			this.lookedAt = 0;
			started = ['A new session. Everything it does is kept under this link.', this.why(request, fits)];
		} else return no('This bridge does not know that kind of order.');
		job.stage = 'working';
		this.tell(job);
		this.post(job, 'started', 'Started', started.filter(Boolean).join('\n'));
		this.save();
	}
	/** Which effort it runs on and who chose it, for the person who wrote the order. */
	why({ effort, effortFrom }, set) {
		if (!effort) return '';
		if (!set) return `Effort: I could not set it to ${effort}, so it runs on what it had.`;
		return `Effort: ${effort}, ${effortFrom === 'hurry' ? 'because it sounded urgent. Say so if you want another' : 'as you said'}.`;
	}
	empty(w) { return `The GPT sessions have nothing left for this window (${label(w)}).${w.resetsAtMillis ? ` It starts anew ${clock(w.resetsAtMillis)}.` : ''} Nothing was sent; please give the work to another AI or ask again then.`; }

	async watch(job) {
		const now = await this.t3.tool('t3_thread_wait', { threadId: job.thread, runId: job.run, timeoutMs: 500 });
		if (now.timedOut || !OVER.has(now.status)) {
			const { thread } = await this.t3.tool('t3_thread_read', { threadId: job.thread, limit: 1 });
			// A question may belong to the turn before this one, which it has to wait for all the same.
			if (!thread.pendingRequestCount) {
				if (job.asked) { Object.assign(job, { asked: null, stage: 'working' }); this.tell(job, ''); this.save(); }
				return;
			}
			const { requestIds } = await this.t3.tool('t3_pending_request', { action: 'list', threadId: job.thread });
			const key = requestIds[0] ?? 'permission';
			if (job.asked === key) return;
			let text = 'It asks for permission to do something. Only you can give that, in T3 Code.';
			if (requestIds.length) {
				const { questions } = await this.t3.tool('t3_pending_request', { action: 'read', threadId: job.thread, requestId: key });
				text = `It asks this. Please answer in T3 Code.\n\n${questions.map((q) => [q.question, ...(q.options ?? []).map((o) => `- ${o.label}`)].join('\n')).join('\n\n')}`;
			}
			Object.assign(job, { asked: key, stage: 'needs_person', asks: (job.asks ?? 0) + 1 });
			this.tell(job, text); this.post(job, `question ${job.asks}`, 'Waiting for you', text); this.save();
			return;
		}
		const { said, error } = await lastWords(this.t3, job.thread, job.run, job.after);
		if (now.status === 'completed' || now.status === 'idle') this.end(job, 'done', 'Done', said ?? 'It ended without a written answer.');
		else this.end(job, 'failed', now.status === 'failed' ? 'Blocked' : 'Stopped', [error ?? (now.status === 'failed' ? 'It ended with an error.' : 'It was stopped in T3 Code.'), said && `Its last words: ${said}`].filter(Boolean).join('\n\n'));
	}

	/** Posts the outcome in the thread the order came from, once. */
	async deliver(job) {
		const { roomId, threadId } = job.request.origin;
		while (job.posts.length && !(job.quiet > Date.now())) {
			const [post] = job.posts;
			try {
				if (post.unsure) {
					const { total } = await this.wabi.tool('read_thread', { roomId, threadId, limit: 1 });
					const { items } = await this.wabi.tool('read_thread', { roomId, threadId, limit: 50, offset: Math.max(0, total - 50) });
					if (items.some((item) => item.text?.trimEnd().endsWith(post.mark))) { job.posts.shift(); this.save(); continue; }
				}
				post.unsure = true; this.save();
				await this.wabi.tool('post_in_thread', { roomId, threadId, body: post.body });
				job.posts.shift(); this.save();
			} catch (error) {
				if (!error.refused) throw error;
				// Such as too many AI posts in a row there. The owner hears it in the private chat instead of not at all.
				post.unsure = false; job.quiet = Date.now() + 60_000;
				if (!post.told) { post.told = true; this.say(`I could not post this in the forum thread yet (${error.message.slice(0, 200)}):\n\n${post.body}`); }
				if (Date.now() - job.at > 86_400_000) job.posts.shift();
				this.save();
				return;
			}
		}
	}
}

/** The `dispatch` command: which AI may pass orders on, to which folders, with which model. */
export async function chooseDispatch(state, wabi, t3, ask, save) {
	const computerId = state.dispatch?.computerId ?? randomUUID();
	// An empty report only asks who there is. The bridge sends the full one again in seconds.
	const { ais = [] } = await wabi.tool('sync_computer', { report: { computerId, projects: [], sessions: [], limits: [], updates: [] } });
	console.log('Your AIs in Wabi. Everything signed in as the same AI counts as one, so give the one that hands out work an AI of its own (Settings > My AI).');
	ais.forEach((ai, n) => console.log(`${n + 1}. @${ai.name}`));
	if (!ais.length) console.log('None is signed in yet.');
	const answer = (await ask('Which one may pass on your orders? Number, or "off" to end this: ')).trim();
	if (answer === 'off') { state.dispatch = noOrders(state.dispatch); save(state); console.log('This computer takes no orders any more. Wabi still shows what is left of your AIs.'); return; }
	const from = ais[Number(answer) - 1];
	if (!from) throw new Error('No such AI. Nothing was changed.');
	const projects = (await t3.tool('t3_project_list')).projects.filter((p) => !p.archivedAt && !p.deletedAt && real(p.workspaceRoot));
	projects.forEach((p, n) => console.log(`${n + 1}. ${p.title}  ${p.workspaceRoot}`));
	const picked = [...new Set((await ask('Approved projects? Numbers with commas: ')).split(',').map((n) => projects[Number(n) - 1]))];
	if (!picked.length || picked.includes(undefined)) throw new Error('No such project. Nothing was changed.');
	const models = (await t3.tool('orchestrator_capabilities')).providers.filter((p) => p.driverKind === 'codex').flatMap((p) => p.models.map((m) => ({ instanceId: p.providerInstanceId, model: m.id })));
	models.forEach((m, n) => console.log(`${n + 1}. ${m.model}`));
	const model = models[Number(await ask('Model for new sessions? Number: ')) - 1];
	if (!model) throw new Error('No such model. Nothing was changed.');
	state.dispatch = { jobs: state.dispatch?.jobs ?? [], told: state.dispatch?.told ?? [], computerId, from: [{ id: from.id, name: from.name }], model, folders: picked.map((p) => ({ projectId: p.id, title: p.title, root: p.workspaceRoot, real: real(p.workspaceRoot) })) };
	save(state);
	console.log(`@${from.name} may now pass on orders for: ${picked.map((p) => p.title).join(', ')}`);
}
