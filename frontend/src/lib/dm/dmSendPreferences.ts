/**
 * Two standing choices that remove a pause before sending in a DM or group.
 *
 * - Update keys automatically (on by default), kept for this device. When a participant's device list changes, the
 *   conversation needs a new key before the next send. With this on, Wabi accepts the devices the
 *   server lists and updates the key by itself instead of stopping to ask. The server already
 *   decides which devices are listed and nothing lets a member check them yet
 *   (docs/ENCRYPTION_STATUS.md, reason 2), so the manual step added a click, not a check.
 *
 * - Start new conversations server-readable (off by default), kept for one account on one server,
 *   because it lets the operator of that server read. A new conversation waits as
 *   "Encryption pending" until everyone's devices are ready. With this on, this member's standing
 *   choice is the server-readable fallback: it is made for them as the conversation opens, and the
 *   conversation is labelled "Server-readable by choice". Every other member still chooses for
 *   themselves, and a conversation that already has encryption on is never changed.
 */
import { derived, get, writable, type Readable } from 'svelte/store';
import { keyOfAccount, onAuthSessionCleared } from '$lib/authSession';
import { canKeepKeys } from '$lib/canKeepKeys';
import { currentUser } from '$lib/presenceIdentity';
import type { E2eeRoomStatus } from '$lib/e2ee';

const AUTO_KEYS = 'wabi.dm.autoUpdateKeys';
const READABLE = 'wabi.dm.readableByDefault';

function kept(key: string): string | null {
	try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(key); } catch { return null; }
}
function keep(key: string, value: boolean): void {
	try { localStorage.setItem(key, value ? '1' : '0'); } catch { /* lasts for this session only */ }
}

const autoKeys = writable(kept(AUTO_KEYS) !== '0');
export const dmAutoUpdateKeys: Readable<boolean> = autoKeys;
export function setDmAutoUpdateKeys(value: boolean): void { keep(AUTO_KEYS, value); autoKeys.set(value); }
/** For the send path, which is not a component. */
export function autoUpdateKeysChosen(): boolean { return get(autoKeys); }

// Without a server in its name it cannot say whom it was meant for.
try { globalThis.localStorage?.removeItem(READABLE); } catch { /* nothing kept */ }

/** Chosen in this window, in case the device keeps nothing. */
const chosenHere = new Map<string, boolean>();
const again = writable({});
export const dmReadableByDefault: Readable<boolean> = derived([currentUser, again], () => {
	const key = keyOfAccount(READABLE);
	return key ? chosenHere.get(key) ?? kept(key) === '1' : false;
});
export function setDmReadableByDefault(value: boolean): void {
	const key = keyOfAccount(READABLE);
	if (!key) return;
	chosenHere.set(key, value);
	keep(key, value);
	again.set({});
}
onAuthSessionCleared(() => again.set({}));
globalThis.window?.addEventListener?.('storage', (event) => {
	if (!event.key?.startsWith(`${READABLE}:`)) return;
	chosenHere.delete(event.key);
	again.set({});
});

export type AutomaticGateAction = 'rekey' | 'server-readable';

type GateStatus = Pick<E2eeRoomStatus, 'enabled' | 'needsRekey' | 'startsAgain' | 'pendingDefault' | 'serverReadableSelected'
	| 'serverReadableAllowedByMe' | 'missingUserIds' | 'currentMembershipRevision' | 'devices'>;

/** What these choices do about a paused conversation, or null when a person has to decide. */
export function automaticGateAction(
	status: GateStatus | null | undefined,
	choices: { autoUpdateKeys: boolean; readableByDefault: boolean },
): AutomaticGateAction | null {
	if (!status) return null;
	if (status.enabled) {
		// Encryption on: the only automatic step is a key update, and only when every participant
		// has a device to receive the new key and this one can make it. Never a step toward server-readable.
		// Where somebody chose server-readable messages since the server lost the conversation, a person decides.
		return status.needsRekey && status.startsAgain !== 'asked' && choices.autoUpdateKeys && !status.missingUserIds?.length && canKeepKeys() ? 'rekey' : null;
	}
	if (!choices.readableByDefault) return null;
	if (status.pendingDefault) return 'server-readable';
	if (status.serverReadableSelected && !status.serverReadableAllowedByMe) return 'server-readable';
	return null;
}

/** One automatic attempt per conversation state: a failure leaves the manual button, not a loop. */
export function automaticGateKey(channelId: string, action: AutomaticGateAction, status: GateStatus): string {
	const devices = (status.devices ?? []).map((device) => `${device.userId}:${device.deviceId}`).sort().join(',');
	return `${channelId}|${status.startsAgain ? 'again' : action}|${status.currentMembershipRevision ?? ''}|${devices}`;
}
