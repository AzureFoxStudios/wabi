/**
 * What a project page says when something was not saved: the server's reason where it gave one, and
 * otherwise whether there was an answer at all. And what to do when an answer got lost: the server may
 * have what was sent, so the page looks before it speaks of somebody else's change.
 */
import { get } from 'svelte/store';
import { RequestTimeoutError } from '$lib/apiRequest';
import { _, dateLocale } from '$lib/i18n';
import { plainUploadText } from '$lib/fileLinks/uploadLinks';
import { limitRefusalText } from '$lib/limitRefusal';

interface Answer { error?: unknown; code?: unknown; until?: unknown }

/** A refused request, with what the server said about it. */
export class WorkflowError extends Error {
	constructor(readonly status: number, readonly answer: Answer | null = null) { super(`Project request failed (${status})`); }
}
/** What was sent first did arrive, and these words can't go into it. They are only here, and go out under another number. */
export class ArrivedBefore extends WorkflowError {
	constructor() { super(409); }
}
/** What was sent first did arrive and is taken back now. The newer words go out in its place, under another number. */
export class TakenBack extends WorkflowError {
	constructor() { super(409); }
}
/** The server says these without a code. */
const SAID: [RegExp, string][] = [
	[/is offered already/, 'offered_already'], [/Too many are in this workroom/, 'workroom_full'],
	[/question on this card changed/, 'question_changed'], [/decision this one replaces/, 'replaced_already'],
	[/person who opened it is not here/, 'form_closed'], [/review is over/, 'review_over']
];
/** The number of something new is taken, by these words or others. */
const numberUsed = (cause: WorkflowError): boolean => /operationId was used|Task changed; reload/.test(String(cause.answer?.error));

/** `changed` is the sentence for something that is another one by now, `failed` for what nobody can explain. */
export function whyNot(cause: unknown, own: { arrived?: string; changed?: string; failed?: string; notAllowed?: string } = {}): string {
	const t = get(_);
	const words = { changed: t('refused.changed_meanwhile'), failed: t('refused.not_saved'), notAllowed: t('pflow.rv_not_allowed'), ...own };
	if (cause instanceof ArrivedBefore) return own.arrived ?? t('refused.arrived_before');
	if (!(cause instanceof WorkflowError)) {
		return cause instanceof RequestTimeoutError || cause instanceof TypeError ? t('refused.no_answer') : words.failed;
	}
	const { status, answer } = cause;
	const known = SAID.find(([words]) => words.test(String(answer?.error)));
	if (known) return t(`refused.${known[1]}`);
	if (status === 409) return words.changed;
	if (status >= 500 && answer?.code == null) return words.failed;
	const limit = limitRefusalText(answer);
	if (limit) return limit;
	if (answer?.code === 'muted') return t('refused.muted');
	// The server has no code for it here, only this sentence (channel_access.rs).
	if (answer?.code === 'rules_ack_required' || /acknowledge this server's current rules/.test(String(answer?.error))) return t('refused.rules');
	if (answer?.code === 'timed_out') {
		const until = typeof answer.until === 'string' ? new Date(answer.until) : null;
		return until && Number.isFinite(until.getTime())
			? t('refused.timed_out', { values: { when: until.toLocaleString(get(dateLocale), { dateStyle: 'medium', timeStyle: 'short' }) } })
			: t('refused.timed_out_open');
	}
	if (typeof answer?.error === 'string' && answer.error.trim() && answer.error !== 'not_found') return answer.error;
	return status === 403 ? words.notAllowed : words.failed;
}

const isConflict = (cause: unknown): boolean => cause instanceof WorkflowError && cause.status === 409;

/**
 * Sends something new under its number. The server takes a number once, so a used one means that an
 * earlier try arrived and its answer got lost, and that the words have changed since. Then `renew` puts
 * the newer words into what is there. It gives null where somebody else has been at it already. `correct`
 * is false where these words may be something else altogether: they were typed over a draft from before.
 */
export async function sendNew<T>(correct: boolean, send: () => Promise<T>, find: () => Promise<T | null | undefined>, holds: (there: T) => boolean, renew: (there: T) => Promise<T | null>): Promise<T> {
	try { return await send(); }
	catch (cause) {
		if (!(cause instanceof WorkflowError) || cause.status !== 409 || !numberUsed(cause)) throw cause;
		const there = await find();
		if (there && holds(there)) return there;
		const renewed = there && correct ? await renew(there) : null;
		if (!renewed) throw new ArrivedBefore();
		return renewed;
	}
}

/** Sends a change to one revision. After a conflict it looks: `arrived` says whether this very change is what is there now. */
export async function sendChange<T>(send: () => Promise<T>, find: () => Promise<T | null | undefined>, arrived: (now: T) => boolean): Promise<T> {
	try { return await send(); }
	catch (cause) {
		if (!isConflict(cause)) throw cause;
		const now = await find().catch(() => null);
		if (now && arrived(now)) return now;
		throw cause;
	}
}

/** The name the server gives to what was sent under a number. */
export const idOf = (kind: 'task' | 'decision' | 'review' | 'rule' | 'handover', operationId: string): string => `${kind}_${operationId.replaceAll('-', '').toLowerCase()}`;
/** The same words, whatever order the fields have. The server keeps the address of an upload without what signed it. */
export function sameWords(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === 'string' && typeof b === 'string') return plainUploadText(a) === plainUploadText(b);
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((one, index) => sameWords(one, b[index]));
	if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return (a ?? null) === (b ?? null);
	const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
	return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((key) => sameWords(x[key], y[key]));
}

/** What is wrong with a field of one thing a line: which line is too long. Empty when all fit. `known` lines pass as they are. */
export function linesProblem(text: string, most: number, known: string[] = []): string {
	const at = text.split('\n').findIndex((line) => [...line.trim()].length > most && !known.includes(line.trim()));
	return at < 0 ? '' : get(_)('refused.line_too_long', { values: { n: at + 1, most } });
}
