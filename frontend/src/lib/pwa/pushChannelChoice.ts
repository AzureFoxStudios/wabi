/**
 * Which channels alert this account, for every place that shows or switches them: Settings ›
 * Notifications and the menu of a channel or folder. The server keeps the list; this is the copy
 * on screen, read again each time one of those places opens.
 */
import { get, writable } from 'svelte/store';
import { ensureChannelMembership } from '$lib/api/channelAccess';
import { getApiBase } from '$lib/api/utils';
import { getStoredDbUserId } from '$lib/authSession';

export type PushChannelChoice = {
	/** `failed` must not read as "all off": nobody knows what is on. */
	state: 'loading' | 'ready' | 'failed';
	on: ReadonlySet<string>;
};

/**
 * Asked for when it is used, never with the app: signing in asks for this file by itself, and if it
 * were one of the app's own files, a line that drops it at that moment would keep the app shut.
 */
const pushClient = () => import('./pushClient');

const EMPTY: ReadonlySet<string> = new Set();
/** Joining a folder's channels at once would be a burst of requests. */
const JOIN_AT_ONCE = 4;

export const pushChannelChoice = writable<PushChannelChoice>({ state: 'loading', on: EMPTY });

const whose = () => `${getApiBase()} ${getStoredDbUserId() ?? ''}`;
let owner = '';
/** Counts loads and changes, so that a load overtaken by either says nothing. */
let turn = 0;

export async function loadPushChannelChoice(): Promise<void> {
	const asked = whose();
	const mine = ++turn;
	// Another account or server: what is shown belongs to somebody else.
	if (asked !== owner) {
		owner = asked;
		pushChannelChoice.set({ state: 'loading', on: EMPTY });
	}
	const on = await pushClient().then((client) => client.getPushChannelPrefs()).catch(() => null);
	if (mine !== turn || asked !== whose()) return;
	pushChannelChoice.set(on ? { state: 'ready', on: new Set(on) } : { state: 'failed', on: EMPTY });
}

export type PushChannelResult =
	/** `closed`: channels that could not be joined, so their alerts stay off. */
	| { saved: true; changed: string[]; closed: string[] }
	| { saved: false };

/** Alerts reach members only, so switching a channel on joins it first, as opening it does. */
export async function switchPushChannels(ids: string[], on: boolean): Promise<PushChannelResult> {
	const asked = whose();
	const before = get(pushChannelChoice).on;
	const wanted = ids.filter((id) => before.has(id) !== on);
	const closed: string[] = [];
	if (on) {
		const waiting = [...wanted];
		await Promise.all(Array.from({ length: JOIN_AT_ONCE }, async () => {
			for (let id = waiting.shift(); id; id = waiting.shift()) {
				try {
					await ensureChannelMembership(id);
				} catch {
					closed.push(id);
				}
			}
		}));
		if (asked !== whose()) return { saved: false };
	}
	const changed = wanted.filter((id) => !closed.includes(id));
	if (changed.length === 0) return { saved: true, changed, closed };
	const after = await pushClient().then((client) => client.changePushChannelPrefs(on ? changed : [], on ? [] : changed)).catch(() => null);
	if (!after || asked !== whose()) return { saved: false };
	// A load that was asked for before this change may still answer; it is out of date now.
	turn += 1;
	pushChannelChoice.set({ state: 'ready', on: new Set(after) });
	return { saved: true, changed, closed };
}
