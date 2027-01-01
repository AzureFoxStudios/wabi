import type { ClientInit } from '@sveltejs/kit';
import { hydrateNativePersistentAuthToken } from '$lib/nativeAuthPersistence';
import { ensureFreshAccessToken } from '$lib/api/authRefresh';
import { getAuthToken } from '$lib/authSession';
import { isDetachedWindow, keepDetachedSessionAlive, startDetachedSession } from '$lib/detachedSession';
import { installAuthKeepAlive } from '$lib/authKeepAlive';
import { getTauriPlatform, isDesktopTauri, isMainWindow } from '$lib/tauri-platform';
import { installTunnelDoor } from '$lib/tunnelDoor';
import { isShowcaseMode } from '$lib/showcase/mode';

// The start screen does not wait for the app's stylesheets (src/app.html), so everything behind it has to.
export const init: ClientInit = async () => {
	await Promise.all([begin(), window.__wabiLook?.()]);
};

// What only the desktop app, the Android app or the showcase needs is loaded there and nowhere else: this file
// comes with every page, an invitation on one bar of signal too.
// SvelteKit awaits native remember-me credentials before session bootstrap.
async function begin(): Promise<void> {
	if (isShowcaseMode()) (await import('$lib/showcase/boundary')).installShowcaseBoundary();
	if (isDesktopTauri()) {
		(await import('$lib/outsideLinks')).installOutsideLinks();
		// First of all requests: over private access none gets through without the key.
		const { invoke } = await import('@tauri-apps/api/core');
		await installTunnelDoor(() => invoke('tailcat_status'), isMainWindow());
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
	const remembered = hydrateNativePersistentAuthToken();
	// After a reload the sign-in is there already, so a locked password store that asks the person first
	// holds nothing up. At the start of the app there is nothing to open without it.
	await (getAuthToken() ? Promise.race([remembered, new Promise((resolve) => setTimeout(resolve, 2000))]) : remembered);
	// A remembered session may hold an expired 15-minute access token; renew it
	// before the socket tries to connect so a relaunch never shows a login screen.
	await ensureFreshAccessToken().catch(() => false);
	// Keep it fresh while the app runs and when it returns from the background.
	installAuthKeepAlive();
	// Call comfort for backgrounded PWAs (wake lock, media session, audio resume).
	// Lazy so the call stores stay out of the boot path.
	void import('$lib/callBackgroundSupport').then((m) => m.installCallBackgroundSupport()).catch(() => undefined);
}
