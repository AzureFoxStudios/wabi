/**
 * The votes of this person, from the press until the server shows them. A vote is a reaction, so two quick
 * presses are two of them, and the wrong one could stay. What somebody wants is kept here instead, by message:
 * a card goes and comes back while they scroll. Only what is missing on the server goes out, and a sign that
 * is on its way is not taken back before it has arrived. So in the end there is what was pressed last.
 */
import { get, writable } from 'svelte/store';
import { _ } from '$lib/i18n';
import { findRow } from '$lib/historyRuns';
import { addReaction, onReactionRefused, removeReaction } from '$lib/messageReactions';
import { channelMessages, isUnsentRow } from '$lib/messageStore';
import { currentUser } from '$lib/presenceStore';
import type { Message } from '$lib/socket-types';
import { connected, getSocket } from '$lib/socketConnection';
import { showToast } from '$lib/toast';
import { getCurrentReactionIdentityIds } from '$lib/userLookupStore';
import { getWabiDB } from '$lib/wabidb';
import { hasEnded, isPollVote, pollIn, voteIndex, type Poll } from './block';
import { afterPress, signsOf, voteId, votesOf, type Wanted } from './count';

/** In milliseconds: how long a vote may stay without an answer on a line that stands, and how long the queue has for what waited in it, and a sign to arrive that nobody here sees any more. */
export const votePatience = { answer: 30_000, queue: 5_000, look: 1_000 };

interface Vote {
	channelId: string;
	messageId: string;
	want: Map<number, boolean>;
	/** Signs on their way: whether they are put there or taken away, over which line, and since when. */
	out: Map<string, { add: boolean; line: string; at: number }>;
	/** Without a line it lies in the queue of this device, and that one sends it: until this moment, once the line is back. */
	queued: number | null;
	/** Something went out over a line that is gone. Whether it arrived is seen once the next one has told. */
	unsure: boolean;
}
const votes = new Map<string, Vote>();

/** What the server may not show yet, by message. A card counts it already. */
export const openVotes = writable<Record<string, Wanted>>({});
const publish = () => openVotes.set(Object.fromEntries([...votes].map(([id, { want }]) => [id, new Map(want)])));

const me = () => getCurrentReactionIdentityIds(get(currentUser));
const lineNow = (): string | null => (get(connected) && getSocket()?.id) || null;

/** The message as this device has it, with its poll. */
function pollAt(channelId: string, messageId: string): { row: Message; poll: Poll } | null {
	const row = findRow(get(channelMessages), channelId, messageId);
	const poll = row && pollIn(row.text ?? '');
	return row && poll ? { row, poll } : null;
}

/** What has to happen to the signs on the server, new ones first: a line that drops in between never leaves the vote gone. */
function missing({ want }: Vote, row: Message): { id: string; add: boolean }[] {
	const signs = signsOf(row.reactions, me());
	return [
		...[...want].filter(([index, yes]) => yes && !signs.has(index)).map(([index]) => ({ id: voteId(index), add: true })),
		...[...want].flatMap(([index, yes]) => (yes ? [] : signs.get(index) ?? [])).map((id) => ({ id, add: false }))
	];
}

function forget({ messageId }: Vote): void {
	votes.delete(messageId);
	publish();
	if (!votes.size) stop();
}

/** The view that held the message has closed, so nobody here sees any more what arrives. A sign on its way that was pressed away again is taken back once it must be there. */
function leave(vote: Vote): void {
	forget(vote);
	const { channelId, messageId, want, out } = vote;
	const wrong = [...out].filter(([id, { add }]) => want.get(voteIndex(id) ?? -1) !== add);
	if (wrong.length) setTimeout(() => { for (const [id, { add }] of wrong) void (add ? removeReaction : addReaction)(channelId, messageId, id); }, votePatience.queue);
}

/** Looks at what the server has by now, and sends what is missing. */
function goOn(vote: Vote): void {
	const there = pollAt(vote.channelId, vote.messageId);
	if (!there) return leave(vote);
	const line = lineNow();
	const mine = new Set([...signsOf(there.row.reactions, me()).values()].flat());
	for (const [id, { add, line: over, at }] of vote.out) {
		const lost = over !== line;
		if (mine.has(id) === add || lost) {
			vote.out.delete(id);
			vote.unsure ||= lost && mine.has(id) !== add;
		// Nobody says why: the card shows again what the server has.
		} else if (Date.now() - at > votePatience.answer) return forget(vote);
	}
	const todo = missing(vote, there.row);
	if (!todo.length && !vote.out.size && !vote.unsure) return forget(vote);
	if (hasEnded(there.poll)) {
		if (todo.length) showToast(get(_)('poll.over'), 'info');
		return forget(vote);
	}
	if (!line) return;
	if (vote.queued !== null) {
		vote.queued = Math.min(vote.queued, Date.now() + votePatience.queue);
		if (Date.now() < vote.queued) return;
		vote.queued = null;
	}
	vote.unsure = false;
	if (!todo.length && !vote.out.size) return forget(vote);
	for (const { id, add } of todo) {
		if (vote.out.has(id)) continue;
		vote.out.set(id, { add, line, at: Date.now() });
		void (add ? addReaction : removeReaction)(vote.channelId, vote.messageId, id);
	}
}
const goOnAll = () => { for (const vote of [...votes.values()]) goOn(vote); };

let writing: Promise<unknown> = Promise.resolve();
/** Without a line: what is missing waits in the queue, in place of what waited there for this poll. Nothing does when somebody is back at what the server has. */
function keepForLater(vote: Vote): void {
	const { channelId, messageId } = vote;
	vote.queued = Infinity;
	writing = writing.then(async () => {
		const db = getWabiDB();
		if (!db) return;
		for (const { id, type, payload } of await db.listQueue({ status: 'pending' })) {
			const waits = payload as { messageId?: string; emojiId?: string } | null;
			if (/^(add|remove)-reaction$/.test(type) && waits?.messageId === messageId && isPollVote(waits.emojiId ?? '')) await db.markSynced(id);
		}
		const there = pollAt(channelId, messageId);
		if (!there || votes.get(messageId) !== vote || get(connected)) return;
		for (const { id, add } of missing(vote, there.row)) await (add ? addReaction : removeReaction)(channelId, messageId, id, there.poll.ends);
	}).catch((error) => console.warn('[poll] a vote could not be kept for later', error));
}

let stop = () => {};
/** Only while a vote is open does anything here listen. */
function watch(): void {
	let online = get(connected);
	const offs = [
		channelMessages.subscribe(goOnAll),
		connected.subscribe((now) => {
			if (online && !now) for (const vote of votes.values()) keepForLater(vote);
			online = now;
			goOnAll();
		}),
		onReactionRefused((messageId) => { const vote = votes.get(messageId); if (vote) forget(vote); })
	];
	const timer = setInterval(goOnAll, votePatience.look);
	stop = () => {
		stop = () => {};
		clearInterval(timer);
		for (const off of offs) off();
	};
	if (!votes.size) stop();
}

/** A press on an answer, on the card or with its sign among the reactions. False when it is no vote. */
export function pressVote(channelId: string, messageId: string, index: number): boolean {
	const there = pollAt(channelId, messageId);
	if (!there || isUnsentRow(there.row) || index >= there.poll.answers.length || !me().length) return false;
	// Asked of the clock, not of the card: that one may not have noticed yet.
	if (hasEnded(there.poll)) {
		showToast(get(_)('poll.over'), 'info');
		return false;
	}
	const had = votes.get(messageId);
	const signs = signsOf(there.row.reactions, me());
	const next = afterPress(there.poll, votesOf(signs, had?.want), index);
	const vote: Vote = had ?? { channelId, messageId, want: new Map(), out: new Map(), queued: null, unsure: false };
	for (const one of new Set([...signs.keys(), ...vote.want.keys(), ...next])) vote.want.set(one, next.includes(one));
	votes.set(messageId, vote);
	publish();
	if (!had && votes.size === 1) watch();
	if (!get(connected)) keepForLater(vote);
	goOn(vote);
	return true;
}
