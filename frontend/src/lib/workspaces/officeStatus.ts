/**
 * The editor header's save state (design contract §7.23): "Saved 09:41". The locality tag beside
 * it already says where the file lives ("Private · this device", "Shared · Editor"), so the
 * status drops the repeated place words and names the time of the last save or sync instead.
 * States that carry their own news ("Offline · changes saved here", "Needs attention") stay
 * as the session words them.
 */
const clock = (at: Date, language?: string) => new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit' }).format(at);
/** What the session says about itself, and the sentence for it (office.state.*). */
const SAID: Record<string, string> = {
	'Saved on this device': 'saved',
	'Synced to this server': 'synced',
	'Saving on this device…': 'saving',
	Loading: 'opening',
	'Needs attention': 'attention',
	'Saved here · not published yet': 'unpublished',
	'Offline · changes saved here': 'offline',
	'Saved here · waiting to sync': 'unsent'
};

/**
 * `where` adds the place to the two settled states, in words that stay visible when the locality
 * tag collapses to a dot: a private file says "this device only", a shared one says where it
 * synced. Without it the status is the bare time. Words the page doesn't know have no key.
 */
export function compactStatus(status: string, at: Date, where?: 'device' | 'server', language?: string): { key: string | null; time: string } {
	const said = SAID[status], place = said === 'saved' && where === 'device' ? '_here' : said === 'synced' && where === 'server' ? '_there' : '';
	return { key: said ? `office.state.${said}${place}` : null, time: clock(at, language) };
}
