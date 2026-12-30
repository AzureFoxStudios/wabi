import { normalizeServerUrl, setConfiguredServerUrl } from './serverUrl';
import { forgetTunnelAddress } from './tunnelDoor';
import { setAuthToken, setPersistentAuthToken, setStoredDbUserId, setStoredUsername } from './authSession';
import { setRefreshToken } from './api/authRefresh';
import { keepDeviceProof } from './deviceProof';
import { nativeAuthQueue } from './nativeAuthQueue';
import { recordSuccessfulServerConnection, renameLocalSavedServer } from './savedServerActions';
import { isDesktopTauri } from './tauri-platform';
import type { HostAccount } from './desktopHostFlow';
export type { HostStatus, HostAccount } from './desktopHostFlow';

export async function canUseDesktopHosting(): Promise<boolean> {
	if (!isDesktopTauri()) return false;
	try { return ['linux', 'windows', 'macos'].includes(await hostCommand<string>('get_platform')); }
	catch { return false; }
}

export async function hostCommand<T>(name: string, args?: Record<string, unknown>): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<T>(name, args);
}

export function useCommunityAccount(server: string, account: HostAccount, communityName?: string): void {
	// The community this app runs itself may stand where a tunnel once was.
	forgetTunnelAddress(server);
	setConfiguredServerUrl(server, true);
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

export async function openCommunity(server: string): Promise<void> {
	forgetTunnelAddress(server);
	setConfiguredServerUrl(server, true);
	// The app hands a new sign-in to the system's own store. Leaving before it is handed over would lose
	// it; a store that asks for a password first goes on by itself.
	await Promise.race([nativeAuthQueue.settled(normalizeServerUrl(server) || server), new Promise((resolve) => setTimeout(resolve, 2000))]);
	// The root route reconnects through the existing scoped auth/socket bootstrap.
	window.location.assign('/');
}
