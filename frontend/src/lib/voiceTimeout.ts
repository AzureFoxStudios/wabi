import { formatTimestampForDisplay } from './displayEnhancements';
import type { Translate } from './i18n/translate';

/** The server refused a voice room because this person is timed out. `message` is ready to show. */
export class VoiceTimeoutError extends Error {
	constructor(
		message: string,
		readonly until: string | null
	) {
		super(message);
		this.name = 'VoiceTimeoutError';
	}
}

/**
 * Why somebody was taken out of a voice room, or not let in, and until when in their own time.
 * A timeout without an end lasts until staff end it.
 */
export function voiceTimeoutText(what: 'refused' | 'removed', until: string | null | undefined, t: Translate, locale: string): string {
	const end = until ? Date.parse(until) : NaN;
	return Number.isFinite(end)
		? t(`voice_rules.timeout_${what}`, { values: { when: formatTimestampForDisplay(end, 'complete', locale) } })
		: t(`voice_rules.timeout_${what}_open`);
}
