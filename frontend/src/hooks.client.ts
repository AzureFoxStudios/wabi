import type { ClientInit, HandleClientError } from '@sveltejs/kit';
import { hydrateNativePersistentAuthToken } from '$lib/nativeAuthPersistence';
import { ensureFreshAccessToken } from '$lib/api/authRefresh';
import { getAuthToken } from '$lib/authSession';
import { isDetachedWindow, keepDetachedSessionAlive, startDetachedSession } from '$lib/detachedSession';
import { isFailedModuleLoad } from '$lib/failedScreenLoad';
import { installAuthKeepAlive } from '$lib/authKeepAlive';
import { getTauriPlatform, isDesktopTauri, isMainWindow } from '$lib/tauri-platform';
import { getConfiguredServerUrl, noServerYet } from '$lib/serverUrl';
import { installTunnelDoor } from '$lib/tunnelDoor';
import { isShowcaseMode } from '$lib/showcase/mode';

// The start screen does not wait for the app's stylesheets (src/app.html), so everything behind it has to.
export const init: ClientInit = async () => {
	await Promise.all([begin(), window.__wabiLook?.()]);
};

// A start that lost a file begins again by itself (src/app.html). Its screen stays until then, instead of an error page.
export const handleError: HandleClientError = ({ error }) => {
	console.error(error); // as SvelteKit does without this hook
	if (isFailedModuleLoad(error) && window.__wabiLostFile?.()) return new Promise<never>(() => {});
};

// What only the desktop app, the Android app or the showcase needs is loaded there and nowhere else: this file
// comes with every page, an invitation on one bar of signal too.
// SvelteKit awaits native remember-me credentials before session bootstrap.
async function begin(): Promise<void> {
	window.dispatchEvent(new CustomEvent('wabi:boot-gate', { detail: { gate: 'shell' } }));
	if (isShowcaseMode()) (await import('$lib/showcase/boundary')).installShowcaseBoundary();
	if (isDesktopTauri()) {
		(await import('$lib/outsideLinks')).installOutsideLinks();
		// First of all requests: over private access none gets through without the key.
		const { invoke } = await import('@tauri-apps/api/core');
		await installTunnelDoor(() => invoke('tailcat_status'), isMainWindow(), { url: getConfiguredServerUrl(), open: (port) => invoke('tailcat_open', { port }), end: () => invoke('tailcat_disconnect') });
	} else if (getTauriPlatform() === 'android') {
		// Its window lets no other site in (own_page.rs): a link there would do nothing.
		(await import('$lib/outsideLinks')).installOutsideLinks();
	}
	if (isDetachedWindow()) {
		// A window opened from the main one borrows its session (detachedSession.ts); never read or renew it here.
		const address = new URL(location.href).searchParams;
		await Promise.race([
			startDetachedSession(address.get('server') || '', address.get('panel') || '').catch(() => undefined),
			new Promise((resolve) => setTimeout(resolve, 4000))
		]);
		keepDetachedSessionAlive(address.get('server') || '');
		return;
	}
	// Nobody has picked a server in the app yet: a sign-in kept from before stays where it is, and nobody is handed it.
	if (!noServerYet()) {
		const remembered = hydrateNativePersistentAuthToken();
		// After a reload the sign-in is there already, so a locked password store that asks the person first
		// holds nothing up. At the start of the app there is nothing to open without it.
		await (getAuthToken() ? Promise.race([remembered, new Promise((resolve) => setTimeout(resolve, 2000))]) : remembered);
		// A remembered session may hold an expired 15-minute access token; renew it
		// before the socket tries to connect so a relaunch never shows a login screen.
		await ensureFreshAccessToken().catch(() => false);
	}
	// Keep it fresh while the app runs and when it returns from the background.
	installAuthKeepAlive();
}
