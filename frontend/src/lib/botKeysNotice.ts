import { derived, get } from 'svelte/store';
import { openAdminSection } from './adminNavigationState';
import { getAuthToken } from './authSession';
import { loadOldBotKeys } from './botKeysAfterHandover';
import { _ } from './i18n';
import { activeServerUrl } from './serverUrl';
import { currentUser } from './socket';
import { toast } from './toast';

/** Tells somebody who became the owner, and an owner who comes back, that a former owner may still
 *  have bot keys. The list itself is on Server Center › AI and bots. Returns what stops it. */
export function startOldBotKeysNotice(): () => void {
	let turn = 0;
	const owned = derived([activeServerUrl, currentUser], ([server, user]) => (user?.highestRole === 'owner' ? server : null));
	const stop = owned.subscribe((server) => {
		const mine = ++turn, token = server === null ? null : getAuthToken(server);
		if (server === null || !token) return;
		void loadOldBotKeys({ server, token }).then((found) => {
			if (mine !== turn || found.view !== 'ready' || !found.bots.length) return;
			const say = get(_);
			toast(say('bot_keys.toast', { values: { count: found.bots.length } }), { action: say('bot_keys.toast_action'), onAction: () => openAdminSection('ai'), timeout: 20_000, tone: 'warning' });
		});
	});
	return () => { turn += 1; stop(); };
}
