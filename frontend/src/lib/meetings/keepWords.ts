/** How long a meeting is kept, in plain words: the same in the form and on the meeting. */
import { retentionLabel } from '$lib/privacy/privacyState';
import { DAY, KEEP_FOR, keepMillisOf, MINUTE, whenOf } from './meeting';

type Translate = (key: string, options?: { values?: Record<string, string | number> }) => string;

/** `at`: when it goes. Nothing for one that stays; the last day is said in hours. */
export function goneWords(at: number, now: number, locale: string | undefined, t: Translate): string {
	if (!Number.isFinite(at)) return '';
	if (at - now >= DAY) return t('meet.gone_on', { values: { day: whenOf({ startsAtMillis: at, lengthMinutes: 0 }, now, locale).day } });
	const minutes = Math.max(1, Math.round((at - now) / MINUTE));
	const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
	return t('meet.gone_in', { values: { away: minutes < 60 ? relative.format(minutes, 'minute') : relative.format(Math.round(minutes / 60), 'hour') } });
}

/** `over`: for so long it has been over. What is shorter than that would be gone at once, and is not on offer. */
export const keepChoices = (now: string, t: Translate, over = 0) => (KEEP_FOR.includes(now) ? KEEP_FOR : [now, ...KEEP_FOR])
	.filter((value) => value === now || (keepMillisOf(value) ?? Infinity) > over)
	.map((value) => ({ value, label: value === 'forever' ? t('meet.keep_forever') : retentionLabel(value, t) ?? value }));
