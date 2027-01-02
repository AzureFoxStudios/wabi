import { normalizeServerUrl, setConfiguredServerUrl } from './serverUrl';
import { forgetTunnelAddress } from './tunnelDoor';
import { browserRemembersSignIn, clearAuthSession, clearStoredIdentity, getAuthToken, setAuthToken, setPersistentAuthToken, setStoredDbUserId, setStoredUsername } from './authSession';
import { endSignInOnServer } from './endServerSignIn';
import { dropAllShared } from './share/sharedInbox';
import { setRefreshToken } from './api/authRefresh';
import { keepDeviceProof } from './deviceProof';
import { nativeAuthQueue } from './nativeAuthQueue';
import { hydrateNativePersistentAuthToken } from './nativeAuthPersistence';
import { recordSuccessfulServerConnection, renameLocalSavedServer } from './savedServerActions';
import { isDesktopTauri, isTauriRuntime } from './tauri-platform';
import { homePath } from './place';
import type { HostAccount } from './hosting/status';
export type { HostStatus, HostAccount } from './hosting/status';

export async function canUseDesktopHosting(): Promise<boolean> {
	if (!isDesktopTauri()) return false;
	try { return ['linux', 'windows', 'macos'].includes(await hostCommand<string>('get_platform')); }
	catch { return false; }
}

export async function hostCommand<T>(name: string, args?: Record<string, unknown>): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<T>(name, args);
}

/**
 * Somebody else takes over this device's place there, or a guest gets an account: whoever was signed
 * in is signed out, here and on the server, with the pictures and files they left. Nothing waits for it.
 */
export function leaveCommunityAccount(server: string): void {
	const token = getAuthToken(server);
	if (!token) {
		// The system's store may still hold a sign-in that did not get read in time.
		if (isTauriRuntime()) setPersistentAuthToken(null, server);
		return;
	}
	void endSignInOnServer(server, token);
	clearAuthSession(server);
	clearStoredIdentity(server);
	if (!browserRemembersSignIn(server)) localStorage.removeItem('wabi_has_logged_in');
	void dropAllShared(normalizeServerUrl(server) ?? server).catch(() => {});
	if (typeof caches !== 'undefined') void caches.keys().then((all) => Promise.all(all.filter((name) => name.startsWith('media-cache-')).map((name) => caches.delete(name)))).catch(() => {});
}

export function useCommunityAccount(server: string, account: HostAccount, communityName?: string): void {
	// The community this app runs itself may stand where a tunnel once was.
	forgetTunnelAddress(server);
	setConfiguredServerUrl(server, true);
	leaveCommunityAccount(server);
	setAuthToken(account.accessToken, server);
	// Before the access token is remembered: the two are kept as a pair, and that one lasts 15 minutes.
	setRefreshToken(account.refreshToken, server);
	setPersistentAuthToken(account.accessToken, server);
	keepDeviceProof(account, server);
	setStoredDbUserId(account.user.id, server);
	setStoredUsername(account.user.username, server);
	recordSuccessfulServerConnection({ url: server, username: account.user.username, dbUserId: account.user.id });
	if (communityName) renameLocalSavedServer(server, communityName);
}

/** At its start the app only reads the sign-in of the community it opens with. This reads another one's, if the system's store answers. */
export async function readStoredSignIn(server: string): Promise<void> {
	if (getAuthToken(server)) return;
	let late = false;
	// After what was asked for before: a read takes the place of a deletion that is still waiting for the store.
	const read = nativeAuthQueue.settled(normalizeServerUrl(server) || server).then(() => late ? undefined : hydrateNativePersistentAuthToken(server));
	await Promise.race([read, new Promise((resolve) => setTimeout(resolve, 2000))]).catch(() => {});
	late = true;
}

/**
 * `instead`: the way back does not lead to this page again. A place in another house keeps its address
 * here: by it the app knows that it has to connect first (`installTunnelDoor`).
 */
export async function openCommunity(server: string, instead = false): Promise<void> {
	setConfiguredServerUrl(server, true);
	// The app hands a new sign-in to the system's own store. Leaving before it is handed over would lose
	// it; a store that asks for a password first goes on by itself.
	await Promise.race([nativeAuthQueue.settled(normalizeServerUrl(server) || server), new Promise((resolve) => setTimeout(resolve, 2000))]);
	// The root route reconnects through the existing scoped auth/socket bootstrap.
	if (instead) window.location.replace(homePath());
	else window.location.assign(homePath());
}
