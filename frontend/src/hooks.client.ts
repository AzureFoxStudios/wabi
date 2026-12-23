import type { ClientInit } from '@sveltejs/kit';
import { hydrateNativePersistentAuthToken } from '$lib/nativeAuthPersistence';
import { ensureFreshAccessToken } from '$lib/api/authRefresh';
import { isDetachedWindow, keepDetachedSessionAlive, startDetachedSession } from '$lib/detachedSession';
import { installAuthKeepAlive } from '$lib/authKeepAlive';
import { installOutsideLinks } from '$lib/outsideLinks';
import { isDesktopTauri } from '$lib/tauri-platform';
import { installShowcaseBoundary } from '$lib/showcase/boundary';

// SvelteKit awaits native remember-me credentials before session bootstrap.
export const init: ClientInit = async () => {
	installShowcaseBoundary();
	if (isDesktopTauri()) installOutsideLinks();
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
	await hydrateNativePersistentAuthToken();
	// A remembered session may hold an expired 15-minute access token; renew it
	// before the socket tries to connect so a relaunch never shows a login screen.
	await ensureFreshAccessToken().catch(() => false);
	// Keep it fresh while the app runs and when it returns from the background.
	installAuthKeepAlive();
	// Call comfort for backgrounded PWAs (wake lock, media session, audio resume).
	// Lazy so the call stores stay out of the boot path.
	void import('$lib/callBackgroundSupport').then((m) => m.installCallBackgroundSupport()).catch(() => undefined);
};
