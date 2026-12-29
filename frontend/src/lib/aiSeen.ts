/**
 * What an AI did with a message: it is reading it, it read it and has nothing to say, or nothing
 * was heard from it at all. The first two are the server's word (`ai-seen`). The third is counted
 * here, on the device of the person who called it, and shown to nobody else.
 */
import { get, writable, type Readable } from 'svelte/store';

export type AiSeenKind = 'reading' | 'nothing' | 'silent';
export type AiNote = { messageId: string; userId: number; name: string; kind: AiSeenKind; until: number };
export type CalledAi = { id: number; name: string };

const MINUTE = 60_000;
/** How long each line stays when nothing follows. An answer may take a while; "nothing to add" is news once. */
export const SHOWN_MS: Record<AiSeenKind, number> = { reading: 3 * MINUTE, nothing: 30_000, silent: 5 * MINUTE };
/** An AI that looks at a chat does so within seconds. Forums are looked at every few minutes. */
export const PATIENCE_MS = { chat: MINUTE, thread: 4 * MINUTE };

export const placeOf = (channelId: string, threadId?: string | null): string => (threadId ? `${channelId}/${threadId}` : channelId);

/** The same rule as the server's: the whole handle, and a dot at the end of a sentence is not part of it. */
export function callsAi(text: string, name: string): boolean {
	if (!name) return false;
	const handle = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return new RegExp(`(?<![a-z0-9_.@-])@${handle}(?![a-z0-9_-]|\\.[a-z0-9_-])`).test(text.toLowerCase());
}

/** Reads the server's word; null for anything else. */
export function parseAiSeen(value: unknown): { place: string; messageId: string; userId: number; name: string; kind: 'reading' | 'nothing' } | null {
	const it = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
	if (typeof it.channelId !== 'string' || typeof it.messageId !== 'string' || typeof it.userId !== 'number' || typeof it.username !== 'string') return null;
	if (it.seen !== 'reading' && it.seen !== 'nothing') return null;
	return { place: placeOf(it.channelId, typeof it.threadId === 'string' ? it.threadId : null), messageId: it.messageId, userId: it.userId, name: it.username, kind: it.seen };
}

const RANK: Record<AiSeenKind, number> = { reading: 0, nothing: 1, silent: 2 };

export function createAiSeen(clock: { now: () => number; later: (run: () => void, ms: number) => unknown; cancel: (timer: unknown) => void }) {
	const notes = writable<Record<string, AiNote[]>>({});
	/** When each AI last gave a sign of life in a place. */
	const heard = new Map<string, number>();
	const timers = new Set<unknown>();
	const after = (ms: number, run: () => void) => {
		const timer = clock.later(() => { timers.delete(timer); run(); }, ms);
		timers.add(timer);
	};
	const sign = (place: string, userId: number) => `${place}\n${userId}`;

	function without(place: string, gone: (note: AiNote) => boolean): void {
		if (!get(notes)[place]?.some(gone)) return;
		notes.update((all) => {
			const { [place]: here = [], ...rest } = all;
			const left = here.filter((note) => !gone(note));
			return left.length ? { ...rest, [place]: left } : rest;
		});
	}
	function put(place: string, note: Omit<AiNote, 'until'>): void {
		const until = clock.now() + SHOWN_MS[note.kind];
		// One line for each AI: the newest word replaces the one before.
		notes.update((all) => ({ ...all, [place]: [...(all[place] ?? []).filter((old) => old.userId !== note.userId), { ...note, until }].sort((a, b) => RANK[a.kind] - RANK[b.kind]) }));
		after(SHOWN_MS[note.kind], () => without(place, (old) => old.userId === note.userId && old.until <= clock.now()));
	}

	return {
		notes: { subscribe: notes.subscribe } as Readable<Record<string, AiNote[]>>,
		/** The server's word. */
		seen(value: unknown): void {
			const word = parseAiSeen(value);
			if (!word) return;
			heard.set(sign(word.place, word.userId), clock.now());
			put(word.place, word);
		},
		/** This AI wrote there. */
		wrote(place: string, userId: number): void {
			heard.set(sign(place, userId), clock.now());
			without(place, (note) => note.userId === userId);
		},
		/** The viewer wrote something. `called` is asked when the time is up: whom it was for. */
		waitFor(place: string, messageId: string, patience: number, called: () => CalledAi[]): void {
			const from = clock.now();
			after(patience, () => {
				for (const ai of called()) {
					if ((heard.get(sign(place, ai.id)) ?? -1) >= from) continue;
					put(place, { messageId, userId: ai.id, name: ai.name, kind: 'silent' });
				}
			});
		},
		/** Another server, another account or a closed connection. */
		clear(): void {
			for (const timer of timers) clock.cancel(timer);
			timers.clear();
			heard.clear();
			notes.set({});
		}
	};
}
