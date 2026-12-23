import { browser, dev } from '$app/environment';
import { loadAllMessages } from '$lib/i18n';

// Wabi is a client-rendered SPA (adapter-static). The dev server's SSR pass trips circular store
// imports, so it is skipped there; production builds keep SvelteKit's default.
export const ssr = !dev;

/**
 * The sign-in page comes with its own words and its page loads the rest with the app. Every other
 * page (and the error page) says more, so it waits for the whole text. Without it the page still
 * opens: better a few missing words than no page.
 */
export async function load({ route }: { route: { id: string | null } }): Promise<void> {
	if (browser && route.id !== '/') await loadAllMessages().catch((error) => console.warn('[i18n] could not load the text of this page', error));
}
