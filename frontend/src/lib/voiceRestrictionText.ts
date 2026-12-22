import type { Translate } from '$lib/i18n/translate';
import type { VoiceAdmissionConstraint, VoicePlace } from './voiceAdmissionState';

type Reasons = Pick<
	VoiceAdmissionConstraint,
	'serverMuted' | 'serverDeafened' | 'mutedIn' | 'deafenedIn' | 'listenOnlyReason' | 'listenOnlySpeakers'
>;

/** One sentence for where a mute or deafen was put, seen from the room `here`. */
function placed(kind: 'muted' | 'deafened', places: VoicePlace[], here: string, t: Translate): string {
	const elsewhere = places.find((place) => place.channelId !== here);
	// The room above comes first: nothing changes here until it is lifted there.
	if (!elsewhere) return t(`voice_rules.${kind}_here`);
	return elsewhere.name
		? t(`voice_rules.${kind}_in`, { values: { room: elsewhere.name } })
		: t(`voice_rules.${kind}_above`);
}

/** Why this person cannot speak (or hear) in a voice room, strongest reason first; '' when they can. */
export function voiceRestrictionText(channelId: string, admission: Reasons | null | undefined, t: Translate): string {
	if (!admission) return '';
	const parts: string[] = [];
	if (admission.serverMuted) parts.push(placed('muted', admission.mutedIn, channelId, t));
	else if (admission.listenOnlyReason === 'timeout') parts.push(t('voice_rules.timeout'));
	else if (admission.listenOnlyReason === 'room') parts.push(t(`voice_rules.listen_${admission.listenOnlySpeakers ?? 'owner'}`));
	if (admission.serverDeafened) parts.push(placed('deafened', admission.deafenedIn, channelId, t));
	return parts.join(' ');
}
