import { derived, get, writable, type Readable } from 'svelte/store';

export type CallRecordingScope = 'direct' | 'group' | 'channel';

export interface RecordingPresenceParticipant {
	userId: string;
	socketId?: string;
	username?: string;
	profilePicture?: string;
}

export const directCallRecordingParticipants = writable<RecordingPresenceParticipant[]>([]);
const here = writable<readonly string[]>([]);
/** The calls that this device records, by their names in callSessionManager. A locked one says it to the others by itself as well. */
export const recordedHere: Readable<readonly string[]> = here;
let recordingHere = '';
/** An end that comes only after the next recording has begun leaves that one alone. */
export function recordsHere(calls: readonly string[], recordingId: string): void {
	if (!calls.length && recordingId !== recordingHere) return;
	recordingHere = recordingId;
	if (get(here).join() !== calls.join()) here.set(calls);
}
export const groupCallRecordingParticipants = writable<Record<string, RecordingPresenceParticipant[]>>({});
export const voiceCallRecordingParticipants = writable<Record<string, RecordingPresenceParticipant[]>>({});

export function setRecordingPresence(
	scope: CallRecordingScope,
	participants: RecordingPresenceParticipant[],
	channelId?: string
): void {
	if (scope === 'direct') {
		directCallRecordingParticipants.set(participants);
		return;
	}

	if (!channelId) return;

	if (scope === 'group') {
		groupCallRecordingParticipants.update((current) => ({
			...current,
			[channelId]: participants
		}));
		return;
	}

	voiceCallRecordingParticipants.update((current) => ({
		...current,
		[channelId]: participants
	}));
}

export function clearRecordingPresence(scope: CallRecordingScope, channelId?: string): void {
	if (scope === 'direct') {
		directCallRecordingParticipants.set([]);
		return;
	}

	if (!channelId) return;

	if (scope === 'group') {
		groupCallRecordingParticipants.update((current) => {
			const next = { ...current };
			delete next[channelId];
			return next;
		});
		return;
	}

	voiceCallRecordingParticipants.update((current) => {
		const next = { ...current };
		delete next[channelId];
		return next;
	});
}

export function clearAllRecordingPresence(): void {
	for (const word of Object.values(words)) word.clear();
	directCallRecordingParticipants.set([]);
	groupCallRecordingParticipants.set({});
	voiceCallRecordingParticipants.set({});
}

/**
 * Server `call-recording-presence-changed` reducer (round 5): upsert/remove
 * ONE recorder per scope. The server sends per-recorder deltas (not full
 * lists), so ordering and multi-recorder states stay correct.
 */
export interface RemoteRecordingPresenceEvent {
	active: boolean;
	scope: CallRecordingScope;
	channelIds?: string[];
	recorder?: { userId?: string; username?: string; profilePicture?: string };
}

export function applyRemoteRecordingPresence(payload: RemoteRecordingPresenceEvent): void {
	const recorderId = payload.recorder?.userId;
	if (!recorderId) return;
	const participant: RecordingPresenceParticipant = {
		userId: recorderId,
		username: payload.recorder?.username,
		profilePicture: payload.recorder?.profilePicture
	};

	if (payload.scope === 'direct') {
		const up = says('server', '', recorderId, payload.active);
		directCallRecordingParticipants.update((list) =>
			payload.active
				? [...list.filter((p) => p.userId !== recorderId), participant]
				: list.filter((p) => p.userId !== recorderId || up)
		);
		return;
	}

	const store =
		payload.scope === 'group' ? groupCallRecordingParticipants : voiceCallRecordingParticipants;
	for (const channelId of payload.channelIds ?? []) {
		const up = says('server', channelId, recorderId, payload.active);
		store.update((byChannel) => {
			const next = { ...byChannel };
			const current = next[channelId] ?? [];
			next[channelId] = payload.active
				? [...current.filter((p) => p.userId !== recorderId), participant]
				: current.filter((p) => p.userId !== recorderId || up);
			if (next[channelId].length === 0) delete next[channelId];
			return next;
		});
	}
}

/** Drop one peer's direct-call REC badge (their call with us ended). */
/** Said on coming into a room or group call: who records there now. Whoever isn't named has stopped meanwhile. */
export function keepRecorders(channelId: string, recorders: string[]): void {
	for (const store of [groupCallRecordingParticipants, voiceCallRecordingParticipants]) {
		store.update(({ [channelId]: here, ...others }) => {
			const still = here?.filter(({ userId }) => says('server', channelId, userId, recorders.includes(userId))) ?? [];
			return still.length ? { ...others, [channelId]: still } : others;
		});
	}
}

export function removeDirectRecordingParticipant(userId: string): void {
	for (const by of ['server', 'lock'] as const) says(by, '', userId, false);
	directCallRecordingParticipants.update((list) => list.filter((p) => p.userId !== userId));
}

/** Who says that somebody records: the server, and the lock of their call by itself (callLock/). By the channel of the call, '' for a call
 *  of two. The sign is up while one of them says so, and each takes back only its own word: the server can neither hide nor end what
 *  comes through a lock, and a lock that ends says nothing about a recording that goes on. */
const words = { server: new Set<string>(), lock: new Set<string>() };
/** Whether the sign is up after this word. */
function says(by: keyof typeof words, channelId: string, userId: string, on: boolean): boolean {
	const about = `${channelId} ${userId}`;
	if (on) words[by].add(about); else words[by].delete(about);
	return words.server.has(about) || words.lock.has(about);
}

/** Somebody says through the lock of a call that they record, or that they don't any more. `channelId`: in the call of this group,
 *  or in this voice room. */
export function recordsUnderLock(who: RecordingPresenceParticipant, on: boolean, channelId = '', scope: CallRecordingScope = 'group'): void {
	const up = says('lock', channelId, who.userId, on);
	const now = (list: RecordingPresenceParticipant[]) => (up === list.some((one) => one.userId === who.userId) ? list : up ? [...list, who] : list.filter((one) => one.userId !== who.userId));
	if (!channelId) { directCallRecordingParticipants.update(now); return; }
	(scope === 'group' ? groupCallRecordingParticipants : voiceCallRecordingParticipants).update(({ [channelId]: before = [], ...others }) => {
		const list = now(before);
		return list.length ? { ...others, [channelId]: list } : others;
	});
}

const naming = writable<readonly (readonly string[])[]>([]);
/** The recorders something on the screen names. CallRecordingSign.svelte names the others. */
export const namedRecorders: Readable<Set<string>> = derived(naming, (lists) => new Set(lists.flat()));

const signs = writable(0);
/** For CallRecordingSign.svelte while it is on the page. */
export function signIsHere(): () => void {
	signs.update((count) => count + 1);
	return () => signs.update((count) => count - 1);
}

/** Once this page can show who records. The app behind the sign-in page may still be loading. */
export const whenSignIsHere = (): Promise<void> => new Promise((here) => {
	const stop = signs.subscribe((count) => { if (count > 0) { here(); queueMicrotask(() => stop()); } });
});

/** For an element that says who records: the ids of those it names. */
export function namesRecorders(_node: HTMLElement, ids: readonly string[]): { update(next: readonly string[]): void; destroy(): void } {
	let mine: readonly string[] | null = null;
	const change = (next: readonly string[] | null): void => {
		const old = mine;
		mine = next;
		naming.update((lists) => [...lists.filter((list) => list !== old), ...(next ? [next] : [])]);
	};
	change([...ids]);
	return { update: (next) => change([...next]), destroy: () => change(null) };
}

/** Who records one of these calls, each person once. */
export function recordersIn(
	calls: Iterable<{ id: string; channelId: string | null; kind: CallRecordingScope }>,
	direct: RecordingPresenceParticipant[],
	groups: Record<string, RecordingPresenceParticipant[]>,
	rooms: Record<string, RecordingPresenceParticipant[]>
): RecordingPresenceParticipant[] {
	const all = new Map<string, RecordingPresenceParticipant>();
	for (const call of calls) {
		const here = call.kind === 'direct' ? direct : ((call.kind === 'group' ? groups : rooms)[call.channelId ?? call.id] ?? []);
		for (const one of here) all.set(one.userId, one);
	}
	return [...all.values()];
}
