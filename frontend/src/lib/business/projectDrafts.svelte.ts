/**
 * What somebody writes on the pages of a project and has not saved: a card, a decision, a review, an
 * automation, the answers to a form, a handover. One draft for each room and place ("decision:new").
 * Another page of the project, another room or a reload takes none of it (draftShelf.ts).
 */
import { onDestroy } from 'svelte';
import { get, writable } from 'svelte/store';
import { askBeforeLeaving } from '$lib/askBeforeLeaving';
import { onSignedOutHere } from '$lib/authSession';
import { composerDraftRealm } from '$lib/composerDraftState';
import { ComposerDraftMemory } from '$lib/composerDrafts';
import { confirmAction } from '$lib/confirm';
import { deviceFull, draftsElsewhere, DraftShelf, keepDraftsNow } from '$lib/draftShelf';
import { captureGroupAccess, groupMembership } from '$lib/groupAccess';
import { _ } from '$lib/i18n';
import { onlyMine, sameSent, sentOnto, thereAs, thingNow, whatArrived, wouldDouble, type Sent } from './projectArrivals';
import { ArrivedBefore, TakenBack, WorkflowError } from './projectRefusal';

/**
 * `words` is null while the form says no more than it did when it opened. `sent` is what went out under
 * this number while nobody knows whether it arrived, `since` that other words were typed after that.
 */
interface ProjectDraft { words: object | null; operationId: string; sent: Sent | null; since: boolean }

export const projectDrafts = new ComposerDraftMemory<ProjectDraft>(composerDraftRealm, new DraftShelf<ProjectDraft>('project',
	// Not sent yet, it has no number worth keeping. So a second window that only looks at it writes no copy.
	({ words, operationId, sent, since }) => words && (sent ? { words, operationId, sent, since } : { words }),
	(kept: Partial<ProjectDraft>) => {
		if (!kept.words || typeof kept.words !== 'object') throw new Error('damaged');
		const sent = kept.sent?.what && typeof kept.operationId === 'string' ? kept.sent : null;
		return { words: kept.words, operationId: kept.operationId ?? '', sent, since: kept.since === true };
	}));
askBeforeLeaving(() => projectDrafts.wouldBeLost());
onSignedOutHere(() => projectDrafts.clear());
groupMembership.onRevoked(({ channelId }) => projectDrafts.remove(channelId));

/** Goes up when a form closes: what waits in a room may be something else now. */
export const projectDraftNews = writable(0);
const news = () => projectDraftNews.update((count) => count + 1);
draftsElsewhere.subscribe(news);

/** The draft of a place is thrown away from outside its form. */
export function dropProjectDraft(channelId: string, place: string): void {
	projectDrafts.drop(channelId, place);
	news();
}

/** Cancel on a form: asks when something would be thrown away. */
export const mayDiscard = async (written: boolean): Promise<boolean> => !written || confirmAction({
	title: get(_)('drafts.discard_title'), body: get(_)('drafts.discard_body'), confirm: get(_)('common.discard'), danger: true
});

export interface KeptWords<T> {
	/** What was written here before, or null. */
	readonly before: T | null;
	/** Something is written that is not saved. */
	readonly written: boolean;
	/** It would survive a reload. */
	readonly kept: boolean;
	/** Somebody looks whether an earlier try arrived. Until then nobody knows who changed the thing. */
	readonly looking: boolean;
	/** Thrown away: nothing of it is kept. Whoever writes on here starts anew. */
	settle(): void;
	/**
	 * Sends the form. `sent` is what goes out, `run` the request. When an earlier try may have arrived, it
	 * looks first and gives what is there. Once it has arrived the draft is gone, also when the form was closed
	 * or opened again meanwhile (`arrived`); words typed since are left alone.
	 */
	send<R>(sent: Sent, run: (by: By<R>) => Promise<R>): Promise<R>;
}
/**
 * `correct`: this form sent other words under the number before. What arrived of them may take these.
 * `unsure`: other words went out under it before. `onto`: the thing that is changed here, when a newer version of
 * it is known than the form has, because an earlier try did arrive for one.
 */
export interface By<R = unknown> { operationId: string; correct: boolean; unsure: boolean; onto: R | null }

/** The numbers this window made. Under one of another window nothing new goes out: the two could say different things. */
const made = new Set<string>();
const newNumber = (): string => {
	const number = crypto.randomUUID();
	made.add(number);
	return number;
};

/** The forms that are open right now, by room and place. */
const open = new Map<string, Set<(saved: unknown) => void>>();
const nameOf = (channelId: string, place: string): string => JSON.stringify([channelId, place]);

/** What was sent has arrived: the draft goes, and a form that still says the same closes. Words typed since stay. */
function finish(channelId: string, place: string, operationId: string, sent: Sent, saved: unknown): void {
	const there = projectDrafts.peek(channelId, place);
	// Other words may have gone out under the same number while somebody looked for these.
	if (!there?.sent || there.operationId !== operationId || there.since || !sameSent(there.sent, sent)) return;
	projectDrafts.drop(channelId, place);
	for (const form of [...(open.get(nameOf(channelId, place)) ?? [])]) form(saved);
	news();
}
const looks = new Map<string, { at: number; done: Promise<void> }>();
/**
 * What was sent from this room and got no answer: whatever did arrive is no draft any more. A form that is
 * open stays, for somebody may be correcting a word in it. Only one that has just opened (`opening`) closes again.
 */
export async function settleArrived(channelId: string, opening = ''): Promise<void> {
	await Promise.all(projectDrafts.places(channelId).map((place) => {
		const draft = projectDrafts.peek(channelId, place);
		if (!draft?.sent || draft.since || (place !== opening && open.get(nameOf(channelId, place))?.size)) return;
		const { operationId, sent } = draft, last = looks.get(operationId);
		if (last && Date.now() - last.at < 10_000) return last.done;
		const done = whatArrived(channelId, sent, operationId)
			.then((found) => { if (found) finish(channelId, place, operationId, sent, found); }, () => { looks.delete(operationId); /* No signal. Sending it looks again. */ });
		looks.set(operationId, { at: Date.now(), done });
		return done;
	}));
}

/** Call it while the component is made. `words` gives what is worth keeping right now, or null. */
export function keepWords<T extends object>(channelId: string, place: string, words: () => T | null, arrived: (saved: never) => void = () => {}): KeptWords<T> {
	const owner = projectDrafts.open(channelId, captureGroupAccess(channelId), place);
	const before = (owner.initial?.words ?? null) as T | null;
	let sent = before ? owner.initial!.sent : null;
	// Only a draft that went out keeps its number: that is how a lost answer is found.
	let operationId = sent ? owner.initial!.operationId : newNumber();
	/** The words that went out. Null: nobody here knows them, for others were typed since. */
	let said = sent && !owner.initial!.since ? JSON.stringify(before) : null;
	// What is typed over a draft from before can be something else altogether.
	let correct = sent === null;
	/** The newest version of the thing that is changed here, as far as an earlier try brought it. */
	let base: unknown = null;
	let settled: string | null = null, opening = true;
	let written = $state(before !== null), kept = $state(true), looking = $state(said !== null);
	const save = () => {
		const now = words(), text = JSON.stringify(now);
		// A form that opens puts its words in order first. They are still the ones that went out.
		if (opening && said !== null) said = text;
		opening = false;
		const same = settled !== null && text === settled;
		if (!same) settled = null;
		written = now !== null && !same;
		owner.save({ words: same ? null : now, operationId, sent, since: sent !== null && text !== said });
		kept = projectDrafts.keeps(channelId);
	};
	$effect(save);
	$effect(() => deviceFull.subscribe(() => { kept = projectDrafts.keeps(channelId); }));
	const anew = () => { operationId = newNumber(); sent = null; said = null; correct = true; };
	const settle = (done = JSON.stringify(words())) => {
		settled = done;
		anew();
		owner.clear();
		save();
	};
	let alive = true;
	const key = nameOf(channelId, place), others = open.get(key) ?? new Set();
	const done = (saved: unknown) => { settle(); arrived(saved as never); };
	open.set(key, others.add(done));
	if (said !== null) void settleArrived(channelId, place).finally(() => { looking = false; });
	onDestroy(() => {
		save();
		alive = false;
		others.delete(done);
		owner.release();
		news();
	});
	async function send<R>(asked: Sent, run: (by: By<R>) => Promise<R>): Promise<R> {
		const now = JSON.stringify(words()), looked = sent !== null;
		if (sent && wouldDouble(sent)) {
			const earlier = sent, found = await whatArrived(channelId, earlier, operationId);
			if (found && sameSent(earlier, asked)) {
				if (alive) settle(now); else finish(channelId, place, operationId, earlier, found);
				return found as R;
			}
			// It did arrive, and this is something else: that goes onto what the earlier one left.
			if (found) { base = onlyMine(earlier, found) ? found : null; sent = null; said = null; }
		} else if (sent && !correct && sent.what !== 'state' && !(sameSent(sent, asked) && (made.has(operationId) || sent.what === 'answers'))) {
			// A draft from before, or from another window that may still be at it. What is there already the server
			// gives again under the same number. Everything else gets a number of its own. The same answers keep theirs:
			// the server compares them itself, and the page sees only the last few of a form.
			const same = sameSent(sent, asked), there = await thereAs(channelId, sent, operationId);
			if (!same || !there) anew();
			if (!same && there) { save(); throw new ArrivedBefore(); }
		}
		// Meanwhile another form here may have taken the draft over. Then that one sends it.
		if (looked && !owner.current()) throw new Error('This draft is open in another form now');
		const onto = base ? sentOnto(asked, base) : null, number = operationId, earlier = { sent, said };
		const next: Sent = { ...(onto ?? asked), unsure: !!earlier.sent && (!!earlier.sent.unsure || !sameSent(earlier.sent, asked)) };
		sent = next;
		said = now;
		save();
		// Should the page die right now, the device has to know that this went out.
		keepDraftsNow();
		try {
			const saved = await run({ operationId: number, correct: correct && !!next.unsure, unsure: !!next.unsure, onto: onto ? base as R : null });
			if (alive) settle(now); else finish(channelId, place, number, next, saved);
			return saved;
		} catch (cause) {
			// These very words went out before, and no others: they arrived, whatever somebody has made of them since.
			const again = cause instanceof ArrivedBefore && earlier.sent && !next.unsure ? await whatArrived(channelId, next, number).catch(() => null) : null;
			if (again) {
				if (alive) settle(now); else finish(channelId, place, number, next, again);
				return again as R;
			}
			if (!alive || !(cause instanceof WorkflowError)) throw cause;
			if (cause instanceof TakenBack) { anew(); return send(asked, run); }
			// The server remembers the number of a form it turned away, so the next try goes under another one.
			const turnedAway = next.what === 'answers' && !cause.answer?.code && (cause.status === 429 || /not here any more/.test(String(cause.answer?.error)));
			const refused = cause.status < 500;
			// Refused, and nothing went out before: another window that saw this on its way may still use the number.
			if (cause instanceof ArrivedBefore || turnedAway || (refused && !earlier.sent)) anew();
			// Otherwise only what went out before can have arrived.
			else if (refused) ({ sent, said } = earlier);
			// Somebody else was faster. The person reads that, and pressed again it goes onto theirs.
			if (cause.status === 409) base = await thingNow(channelId, next).catch(() => null) ?? base;
			save();
			throw cause;
		}
	}
	return {
		before,
		get written() { return written; },
		get kept() { return kept; },
		get looking() { return looking; },
		settle: () => settle(),
		send
	};
}

/**
 * The same for a form whose fields are one `$state` object: what was written before is put into it.
 * `revision` is the one of the thing that is changed here. Another one in `before` says that it has moved on since.
 */
export function keepForm<T extends object>(channelId: string, place: string, fields: T, { revision = 0, arrived }: { revision?: number; arrived?: (saved: never) => void } = {}): KeptWords<T & { revision: number }> {
	const empty = JSON.stringify($state.snapshot(fields));
	let began = revision;
	const kept = keepWords<T & { revision: number }>(channelId, place, () => {
		const now = $state.snapshot(fields) as T;
		return JSON.stringify(now) === empty ? null : { ...now, revision: began };
	}, arrived);
	const before = kept.before as Record<string, unknown> | null;
	const into = fields as Record<string, unknown>;
	// A draft can be from before an update: only fields that still exist and are of the same kind.
	if (kept.before) began = kept.before.revision;
	if (before) for (const key of Object.keys(into)) {
		const now = into[key], then = before[key];
		if (then !== undefined && Array.isArray(then) === Array.isArray(now) && (now === null || then === null || typeof then === typeof now)) into[key] = then;
	}
	return kept;
}

const CARRIES = ['title', 'question', 'name', 'note', 'answer', 'left', 'reason', 'summary', 'done', 'description'];
const ALSO = ['notes', 'blockedReason', 'decisionQuestion', 'source', 'passed', 'failed', 'notRun', 'questions'];
function texts(draft: object | null | undefined, keys: string[]): string[] {
	const held = (draft && 'draft' in draft ? draft.draft : draft ?? {}) as Record<string, unknown>;
	return [...keys.map((key) => held[key]), ...(Array.isArray(held.answers) ? held.answers : [])]
		.filter((one): one is string => typeof one === 'string' && one.trim() !== '').map((one) => one.trim());
}
/** All of its text, to take it somewhere else. */
export const textOf = (draft: object | null | undefined): string => texts(draft, [...CARRIES, ...ALSO]).join('\n\n');
/** A few words of a draft, to tell which one it is. */
export function wordsOf(draft: object | null | undefined): string {
	const text = texts(draft, CARRIES)[0]?.replace(/\s+/g, ' ') ?? '';
	return text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text;
}
/** What was begun on a page of the project: all of it, or the one thing somebody wants to go on with. */
export function begunOn(channelId: string, wanted: string): string[] {
	const places = projectDrafts.places(channelId);
	return places.includes(wanted) ? [wanted] : places;
}
