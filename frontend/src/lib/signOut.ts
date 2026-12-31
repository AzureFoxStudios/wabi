/** Signing out is asked for in one way: from the You page, from Settings and with "/logout". */
import { get, writable } from 'svelte/store';
import { brandName } from '$lib/branding';
import { confirmAction } from '$lib/confirm';
import { _ } from '$lib/i18n';
import { currentSavedServer } from '$lib/savedServers';

/** How the shell on screen signs out. Null where there is none, as in a panel in a window of its own. */
export const signOutOfShell = writable<(() => void) | null>(null);

export function confirmSignOut(server = get(currentSavedServer)?.effectiveName || brandName): Promise<boolean> {
	const words = get(_);
	const values = { server };
	return confirmAction({
		title: words('settings.sign_out_confirm', { values }),
		body: words('shell.you.sign_out_body', { values }),
		confirm: words('settings.tabs.logout'),
		// The question opens on Cancel: a second Enter after "/logout" must not sign out.
		danger: true
	});
}
