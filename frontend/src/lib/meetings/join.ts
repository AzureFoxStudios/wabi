/** Apart from actions.ts, which comes later: the message field and the line on top of a room need only this. */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { activeVoiceChannel, joinVoiceChannel, leaveVoiceChannel } from '$lib/socket';
import { activeVoiceChannel as callVoiceChannel } from '$lib/callingStateStores';
import { showToast } from '$lib/toast';
import { VoiceTimeoutError } from '$lib/voiceTimeout';

/** Into the voice room, to talk. Whoever is in another one leaves it: a second room is only for listening. */
export async function hopIn(voiceRoom: string): Promise<void> {
	try {
		const before = get(callVoiceChannel)?.id ?? get(activeVoiceChannel);
		if (before && before !== voiceRoom) await leaveVoiceChannel(before);
		await joinVoiceChannel(voiceRoom);
	} catch (error) {
		// The first was said already, the second is somebody who changed their mind.
		if (error instanceof VoiceTimeoutError || (error as Error | null)?.name === 'AbortError') return;
		showToast(get(_)('chan_sidebar.err_join_voice'), 'error');
	}
}
