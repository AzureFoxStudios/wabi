import { browser, dev } from '$app/environment';
import { loadAllMessages } from '$lib/i18n';
import { withRetries } from '$lib/withRetries';

// Wabi is a client-rendered SPA (adapter-static). The dev server's SSR pass trips circular store
// imports, so it is skipped there; production builds keep SvelteKit's default.
export const ssr = !dev;

/**
 * The sign-in page, an invitation and the opening page come with their own words; the rest loads with
 * the app. Every other page (and the error page) says more, so it waits for the whole text. If that stays away, the
 * page still opens, and its words appear as soon as they arrive.
 */
export async function load({ route }: { route: { id: string | null } }): Promise<void> {
	if (!browser || route.id === '/(app)' || route.id === '/join' || route.id === '/(app)/opening') return;
	const text = async () => { await window.__wabiFetchText?.(); await loadAllMessages(); };
	await withRetries(text).catch((error) => {
		console.warn('[i18n] could not load the text of this page', error);
		void withRetries(text, [5000, 15_000, 60_000]).catch(() => undefined);
	});
}
