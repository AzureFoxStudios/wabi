import { get } from 'svelte/store';
import { railDensity, railSide, railLayoutLoaded, type RailDensity, type RailSide } from './layoutStoreStates';
import { mergeIntoServerContainer } from './docking/layoutPersistence';
import { getApiBase } from '$lib/api/utils';
import { authSessionGeneration, getAuthToken, getStoredDbUserId } from '$lib/authSession';

const PERSIST_DEBOUNCE_MS = 500;

/**
 * The server rail's density and side are kept inside the same `/api/user/layout` container as the docking layout
 * and the theme (keys: layout, theme, railDensity, railSide). This module only reads and writes the two rail keys.
 * Writes go through mergeIntoServerContainer so the other slots survive.
 *
 * Until January 2027 the page wrote both keys by itself on every start, so nearly every account holds
 * `railSide: 'left'` without anybody having chosen it, and the rail stood beside the channel list whatever was
 * stored. A plain 'left' therefore still means "beside the channel list", and a chosen left is written as
 * CHOSEN_LEFT. Nobody wrote 'right' by accident.
 */
const CHOSEN_LEFT = 'left-edge';

type Slot = 'railDensity' | 'railSide';
type StoredRail = Partial<Record<Slot, string>>;

const sideOf = (stored: unknown): RailSide | null => (stored === 'right' ? 'right' : stored === CHOSEN_LEFT ? 'left' : null);
const sideWord = (side: RailSide | null): string => (side === 'left' ? CHOSEN_LEFT : side ?? 'left');

function isRailDensity(v: unknown): v is RailDensity {
	return v === 'full' || v === 'icons-only' || v === 'hidden';
}

/** Changed on this page and not yet with the account: the account's answer must not undo it. */
const waiting = new Set<Slot>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function show(stored: StoredRail): void {
	if (!waiting.has('railDensity') && isRailDensity(stored.railDensity)) railDensity.set(stored.railDensity);
	if (!waiting.has('railSide') && stored.railSide !== undefined) railSide.set(sideOf(stored.railSide));
}

/** What this account had here last, so the rail doesn't change sides on every start while the account is asked. */
const copyKey = (): string => `wabi.serverRail:${getApiBase()}:${getStoredDbUserId() ?? ''}`;

function readCopy(): StoredRail {
	try {
		return (JSON.parse(localStorage.getItem(copyKey()) ?? '{}') as StoredRail | null) ?? {};
	} catch {
		return {};
	}
}

function keepCopy(): void {
	try {
		localStorage.setItem(copyKey(), JSON.stringify({ railDensity: wordNow('railDensity'), railSide: wordNow('railSide') }));
	} catch {
		// Without storage the account is still asked on every start.
	}
}

export async function loadRailLayout(): Promise<void> {
	const token = getAuthToken();
	if (!token) {
		railLayoutLoaded.set(true);
		return;
	}
	show(readCopy());
	const session = authSessionGeneration();
	try {
		const res = await fetch(`${getApiBase()}/api/user/layout`, {
			headers: { Authorization: `Bearer ${token}` }
		});
		if (!res.ok) return;
		const body: { layoutJson: string | null; updatedAt: number | null } = await res.json();
		if (authSessionGeneration() !== session) return;
		if (body.layoutJson) show(JSON.parse(body.layoutJson) as StoredRail);
		keepCopy();
		railLayoutLoaded.set(true);
	} catch {
		// What is shown stays. It is not written back: nobody knows what the account has.
	}
}

/** The rows and commands that change the rail save through these. Nothing else writes the two keys. */
export function setRailDensity(value: RailDensity): void {
	railDensity.set(value);
	save('railDensity');
}

export function setRailSide(value: RailSide): void {
	railSide.set(value);
	save('railSide');
}

const wordNow = (slot: Slot): string => (slot === 'railSide' ? sideWord(get(railSide)) : get(railDensity));

function save(slot: Slot): void {
	waiting.add(slot);
	keepCopy();
	if (persistTimer) clearTimeout(persistTimer);
	persistTimer = setTimeout(async () => {
		const sent = [...waiting].map((one) => [one, wordNow(one)] as const);
		const token = getAuthToken();
		// Both at once: a server's address is taken together with its key. They still go one after the other.
		const taken = token ? await Promise.all(sent.map(([one, word]) => mergeIntoServerContainer(token, one, word))) : [];
		// What didn't get through goes along with the next change.
		sent.forEach(([one, word], at) => { if (taken[at] && wordNow(one) === word) waiting.delete(one); });
	}, PERSIST_DEBOUNCE_MS);
}
