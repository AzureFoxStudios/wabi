/** The whole message a friend in another house gets: where the app is, what to press, and the code. */
import type { Terms } from '../invitationWay';

/** Where a friend gets the app. The same page as in `routes/opening`. */
const APP = 'https://github.com/AzureFoxStudios/wabi/releases/tag/dev';
type Words = (key: string, options?: { values?: Record<string, string | number> }) => string;

export function letter(t: Words, locale: string | null | undefined, name: string, code: string, { until, places }: Terms): string {
	return t('host_page.message', { values: {
		name, app: APP, button: t('host_page.have_invitation'), code,
		terms: t('host_page.message_terms', { values: {
			who: places === null ? 'all' : places === 1 ? 'one' : 'many', count: places ?? 0,
			ends: until === null ? 'never' : 'then',
			// It may be read in another part of the world, and in more than a week.
			time: until === null ? '' : new Date(until).toLocaleString(locale ?? undefined, { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
		} })
	} });
}
