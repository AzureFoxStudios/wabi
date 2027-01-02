/** The desktop profile owns the process; the normal server registry owns client accounts. */
import type { StarterChannel } from './api/auth';
import { PlainProblem } from './hosting/plainProblem';
import type { HostAccount, HostCommand, HostStatus } from './hosting/status';

/** What an account needs. The server has the last word; this only spares a start for nothing. */
export const MAX_NAME = 32;
export const MIN_PASSWORD = 8;

export async function createHostedCommunity(
	command: HostCommand,
	input: { communityName: string; username: string; password: string; handle?: string; starterChannels?: StarterChannel[] }
): Promise<{ host: HostStatus; account: HostAccount }> {
	const communityName = input.communityName.trim();
	const username = input.username.trim();
	if (!communityName || communityName.length > 80) throw new PlainProblem('host_page.problem_place_name');
	if (!username || [...username].length > MAX_NAME) throw new PlainProblem('join_page.problem_name');
	if (input.password.length < MIN_PASSWORD) throw new PlainProblem('join_page.problem_password_short');
	if (input.starterChannels && (input.starterChannels.length > 12 || input.starterChannels.some(channel => !channel.name.trim() || !['text', 'voice'].includes(channel.kind)))) {
		throw new PlainProblem('host_page.problem_rooms');
	}
	const started = await command<HostStatus>('host_start');
	if (!started.ready || !started.localUrl || started.setupRequired === null) throw started.error ? new Error(started.error) : new PlainProblem('host_page.problem_start');
	if (!started.setupRequired) throw new PlainProblem('host_page.problem_owned');
	const account = await command<HostAccount>('host_account', {
		username, password: input.password, register: true, communityName, starterChannels: input.starterChannels,
		...(input.handle ? { handle: input.handle } : {})
	});
	return { host: started, account };
}

/**
 * The address friends were last given. A place starts shut each time the computer starts, and a home
 * network may hand this computer another number by then: the friends' links would lead nowhere.
 */
const SHARED = 'wabi.host.shared.v1';
/** In place of an address: friends were let in, but only from other houses. */
export const AWAY = 'away';
type Store = Pick<Storage, 'getItem' | 'setItem'>;

export function rememberSharedAddress(store: Store, host: HostStatus, address: string): void {
	try { store.setItem(SHARED, JSON.stringify({ serverId: host.serverId, address })); } catch { /* it will only be asked again */ }
}

/** Empty while nobody was ever let in, null when that is not known (a place from before this was kept). */
export function sharedAddress(store: Store, host: HostStatus | null): string | null {
	try {
		const kept = JSON.parse(store.getItem(SHARED) ?? 'null') as { serverId?: unknown; address?: unknown } | null;
		return host?.serverId && kept?.serverId === host.serverId && typeof kept.address === 'string' ? kept.address : null;
	} catch { return null; }
}

/**
 * Letting friends in from other houses came later than the Wi-Fi. Whoever said yes only to the Wi-Fi
 * is asked once more, with the words for both.
 */
const ANYWHERE = 'wabi.host.anywhere.v1';
export function rememberAnywhere(store: Store, host: HostStatus): void {
	try { store.setItem(ANYWHERE, host.serverId ?? ''); } catch { /* it will only be asked again */ }
}
export function saidAnywhere(store: Store, host: HostStatus): boolean {
	try { return !!host.serverId && store.getItem(ANYWHERE) === host.serverId; } catch { return false; }
}

/**
 * Restore a snapshot. A restore writes a new sign-in key (owner answer 42), so
 * the window's stored owner sign-in is dead: forget it for the address before
 * and after the restore, so the page shows its sign-in form again. A call the
 * native side refused outright changed nothing and keeps the sign-in.
 */
export async function restoreHostedSnapshot(
	command: HostCommand,
	id: string,
	previousUrl: string | null | undefined,
	clearToken: (url: string) => void
): Promise<HostStatus> {
	const restored = await command<HostStatus>('host_restore', { id, confirm: true });
	for (const url of new Set([previousUrl, restored.localUrl])) if (url) clearToken(url);
	return restored;
}
