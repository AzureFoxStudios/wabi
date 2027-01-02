/** Staff send a guest away: nobody can be banned who has no account behind them, so their visit ends for good. */
import { get } from 'svelte/store';
import { ensureFreshAccessToken } from './api/authRefresh';
import { getAuthToken } from './authSession';
import { confirmAction } from './confirm';
import { _ } from './i18n';
import { getServerUrl } from './serverUrl';

/** Asks first. Null: they pressed Cancel. Throws when it did not work. */
export async function sendGuestAway(guest: { dbUserId?: number | null; username: string }): Promise<true | null> {
	const t = get(_), server = getServerUrl();
	if (!guest.dbUserId || !await confirmAction({
		title: t('send_away.ask', { values: { name: guest.username } }),
		body: t('send_away.text'),
		confirm: t('send_away.do'),
		cancel: t('common.cancel'),
		danger: true
	})) return null;
	await ensureFreshAccessToken(server).catch(() => false);
	const response = await fetch(`${server}/api/admin/guests/${guest.dbUserId}/end`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${getAuthToken(server) ?? ''}` },
		credentials: 'omit',
		signal: AbortSignal.timeout(20_000)
	});
	if (!response.ok) throw new Error(`Ending the visit: ${response.status} ${await response.text().catch(() => '')}`);
	return true;
}
