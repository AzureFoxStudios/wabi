/**
 * What staff see and can do about one person in a voice room: where a mute or deafen was put, and
 * the mute, deafen and lift actions the server already has. The server decides again on each one.
 */
import type { Translate } from '$lib/i18n/translate';
import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
import { getAuthToken } from './authSession';
import { getSocket } from './socketConnection';
import { getServerUrl } from './serverUrl';
import type { VoicePlace } from './voiceAdmissionState';

export type VoiceStaffAnswer = { mutedIn: VoicePlace[]; deafenedIn: VoicePlace[] };
export type VoiceStaffAction = 'voice-mute' | 'voice-unmute' | 'voice-deafen' | 'voice-undeafen';

export async function loadVoiceRestrictions(channelId: string, userId: number): Promise<VoiceStaffAnswer> {
	const token = getAuthToken();
	if (!token) throw new Error('not signed in');
	const response = await fetch(`${getServerUrl()}/api/voice-policy/${encodeURIComponent(channelId)}/restrictions/${userId}`, {
		credentials: 'include',
		headers: { Authorization: `Bearer ${token}` }
	});
	if (!response.ok) throw new Error(`voice restrictions request failed (${response.status})`);
	const data = await response.json();
	if (!Array.isArray(data?.mutedIn) || !Array.isArray(data?.deafenedIn)) throw new Error('unclear answer');
	return { mutedIn: data.mutedIn, deafenedIn: data.deafenedIn };
}

export function sendVoiceStaffAction(action: VoiceStaffAction, channelId: string, targetUserId: number): void {
	getSocket()?.emit(action, { channelId, targetUserId });
}

/** The menu rows. `answer` is null while it loads and 'failed' when the server did not say. */
export function voiceStaffItems(options: {
	t: Translate;
	here: string;
	answer: VoiceStaffAnswer | 'failed' | null;
	/** Moderators see where; only admins and the owner mute and deafen. */
	canMute: boolean;
	act: (action: VoiceStaffAction, channelId: string) => void;
}): MenuEntry[] {
	const { t, here, answer, canMute, act } = options;
	if (answer === null) return [{ id: 'loading', label: t('voice_rules.staff_loading'), disabled: true }];
	if (answer === 'failed') return [{ id: 'failed', label: t('voice_rules.staff_failed'), disabled: true }];
	const items: MenuEntry[] = [];
	for (const [word, places, place, lift] of [
		['muted', answer.mutedIn, 'voice-mute', 'voice-unmute'],
		['deafened', answer.deafenedIn, 'voice-deafen', 'voice-undeafen']
	] as const) {
		if (items.length > 0) items.push({ id: `${word}-rule`, type: 'separator' });
		if (places.length === 0) {
			items.push(canMute
				? { id: place, label: t(`voice_rules.staff_${word}_put`), hint: t('voice_rules.staff_below'), icon: word === 'muted' ? 'micOff' : 'headphonesOff', seal: true, onSelect: () => act(place, here) }
				: { id: place, label: t(`voice_rules.staff_${word}_no`), disabled: true });
			continue;
		}
		// Lifted where it was put. While one above holds, lifting here would change nothing.
		const above = places.some((spot) => spot.channelId !== here);
		places.forEach((spot, index) => {
			const room = spot.channelId === here ? t('voice_rules.staff_this_room') : spot.name ?? t('voice_rules.staff_hidden_room');
			const liftable = canMute && spot.channelId !== null && (spot.channelId !== here || !above);
			items.push({
				id: `${lift}-${index}`,
				label: t(liftable ? `voice_rules.staff_${word}_lift` : `voice_rules.staff_${word}_where`, { values: { room } }),
				icon: word === 'muted' ? 'mic' : 'headphones',
				keepCase: true,
				disabled: !liftable,
				onSelect: () => act(lift, spot.channelId ?? here)
			});
		});
	}
	return items;
}
