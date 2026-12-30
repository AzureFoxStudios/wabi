/**
 * Two standing choices, kept on this device, that remove a pause before sending in a DM or group.
 *
 * - Update keys automatically (on by default). When a participant's device list changes, the
 *   conversation needs a new key before the next send. With this on, Wabi accepts the devices the
 *   server lists and updates the key by itself instead of stopping to ask. The server already
 *   decides which devices are listed and nothing lets a member check them yet
 *   (docs/ENCRYPTION_STATUS.md, reason 2), so the manual step added a click, not a check.
 *
 * - Start new conversations server-readable (off by default). A new conversation waits as
 *   "Encryption pending" until everyone's devices are ready. With this on, this member's standing
 *   choice is the server-readable fallback: it is made for them as the conversation opens, and the
 *   conversation is labelled "Server-readable by choice". Every other member still chooses for
 *   themselves, and a conversation that already has encryption on is never changed.
 */
import { get, writable, type Writable } from 'svelte/store';
import { canKeepKeys } from '$lib/canKeepKeys';
import type { E2eeRoomStatus } from '$lib/e2ee';

function stored(key: string, fallback: boolean): { store: Writable<boolean>; set: (value: boolean) => void } {
	let initial = fallback;
	try {
		const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
		if (raw === '1') initial = true;
		else if (raw === '0') initial = false;
	} catch { /* the default stands */ }
	const store = writable<boolean>(initial);
	return {
		store,
		set(value: boolean) {
			try { localStorage.setItem(key, value ? '1' : '0'); } catch { /* lasts for this session only */ }
			store.set(value);
		}
	};
}

const autoKeys = stored('wabi.dm.autoUpdateKeys', true);
const readable = stored('wabi.dm.readableByDefault', false);

export const dmAutoUpdateKeys = autoKeys.store;
export const setDmAutoUpdateKeys = autoKeys.set;
/** For the send path, which is not a component. */
export function autoUpdateKeysChosen(): boolean { return get(autoKeys.store); }
export const dmReadableByDefault = readable.store;
export const setDmReadableByDefault = readable.set;

export type AutomaticGateAction = 'rekey' | 'server-readable';

type GateStatus = Pick<E2eeRoomStatus, 'enabled' | 'needsRekey' | 'pendingDefault' | 'serverReadableSelected'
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
		return status.needsRekey && choices.autoUpdateKeys && !status.missingUserIds?.length && canKeepKeys() ? 'rekey' : null;
	}
	if (!choices.readableByDefault) return null;
	if (status.pendingDefault) return 'server-readable';
	if (status.serverReadableSelected && !status.serverReadableAllowedByMe) return 'server-readable';
	return null;
}

/** One automatic attempt per conversation state: a failure leaves the manual button, not a loop. */
export function automaticGateKey(channelId: string, action: AutomaticGateAction, status: GateStatus): string {
	const devices = (status.devices ?? []).map((device) => `${device.userId}:${device.deviceId}`).sort().join(',');
	return `${channelId}|${action}|${status.currentMembershipRevision ?? ''}|${devices}`;
}
