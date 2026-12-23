/** Asks staff for the reason, takes the AI out of the room and says what came of it. */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { ensureFreshAccessToken } from '$lib/api/authRefresh';
import { askText } from '$lib/ask';
import { authSessionGeneration, getAuthToken } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { showToast } from '$lib/toast';
import { revealHidden } from './nameMarks';
import { refreshRoomAis } from './roomAiPlace';
import { removeAiFromRoom, type AiRemoval, type RemovalAnswer } from './aiRoomRemoval';

export async function askAndRemoveAi(removal: AiRemoval, channelId: string): Promise<void> {
	const t = get(_), server = getServerUrl(), generation = authSessionGeneration(server);
	const name = revealHidden(removal.name);
	const reason = await askText({
		title: t('room_ai.remove_title', { values: { name } }), body: t('room_ai.remove_body'),
		label: t('room_ai.remove_reason'), confirm: t('room_ai.remove_confirm'), cancel: t('common.cancel'), maxLength: 280
	});
	// Agreed on the server and by the account it was asked for.
	if (!reason || server !== getServerUrl() || generation !== authSessionGeneration(server)) return;
	await ensureFreshAccessToken(server).catch(() => undefined);
	if (server !== getServerUrl() || generation !== authSessionGeneration(server)) return;
	const token = getAuthToken(server);
	const answer: RemovalAnswer = token ? await removeAiFromRoom({ server, token }, removal, channelId, reason) : { key: 'room_ai.remove_failed', error: true };
	showToast(t(answer.key, { values: { name, reason: answer.reason ?? '' } }), answer.error ? 'error' : 'info');
	if (server === getServerUrl()) await refreshRoomAis(channelId);
}
