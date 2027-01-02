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
	underLock.clear();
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
		if (!payload.active && saysItself('', recorderId)) return;
		directCallRecordingParticipants.update((list) =>
			payload.active
				? [...list.filter((p) => p.userId !== recorderId), participant]
				: list.filter((p) => p.userId !== recorderId)
		);
		return;
	}

	const store =
		payload.scope === 'group' ? groupCallRecordingParticipants : voiceCallRecordingParticipants;
	for (const channelId of payload.channelIds ?? []) {
		store.update((byChannel) => {
			const next = { ...byChannel };
			const current = next[channelId] ?? [];
			next[channelId] = payload.active
				? [...current.filter((p) => p.userId !== recorderId), participant]
				: current.filter((p) => p.userId !== recorderId || saysItself(channelId, recorderId));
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
			const still = here?.filter((one) => recorders.includes(one.userId) || saysItself(channelId, one.userId)) ?? [];
			return still.length ? { ...others, [channelId]: still } : others;
		});
	}
}

export function removeDirectRecordingParticipant(userId: string): void {
	underLock.get('')?.delete(userId);
	directCallRecordingParticipants.update((list) => list.filter((p) => p.userId !== userId));
}

/** Who says through the lock of a call that they record: by its channel, and '' for the call of two. The server can neither hide that
 *  nor take it back. */
const underLock = new Map<string, Set<string>>();
const saysItself = (channelId: string, userId: string): boolean => underLock.get(channelId)?.has(userId) === true;
/** `channelId`: in the call of this group, or in this voice room. */
export function recordsUnderLock(who: RecordingPresenceParticipant, on: boolean, channelId = '', scope: CallRecordingScope = 'group'): void {
	const said = underLock.get(channelId) ?? new Set<string>();
	if (on) underLock.set(channelId, said.add(who.userId)); else said.delete(who.userId);
	const now = (list: RecordingPresenceParticipant[]) => (!on ? list.filter((one) => one.userId !== who.userId) : list.some((one) => one.userId === who.userId) ? list : [...list, who]);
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
