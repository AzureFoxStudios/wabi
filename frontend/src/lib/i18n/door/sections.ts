/**
 * The parts of the language files that the sign-in page, the opening page and the frame around every page but an invitation use.
 * A production build ships only these with the first page (the `wabi-door-messages` plugin in
 * vite.config.ts); what else the app says follows with it, and the rest right behind. A whole file is
 * 170 to 250 kB on the line, these parts are about 20.
 *
 * `node scripts/check-first-visit.mjs`, after a build, names a part that is used there and missing here.
 */
export const DOOR_SECTIONS = [
	'app_page', 'calls', 'channel_type', 'common', 'community_roles', 'connection_badge', 'delivery', 'desktop', 'device_keys', 'downtime', 'error_page', 'first_room', 'follow_level', 'guest_closing',
	'join_page', 'jump', 'layout', 'limit_refusal', 'login', 'login_connection', 'lore_viewer', 'main_layout', 'messages', 'outside_link',
	'opening_page', 'owner_recovery', 'panels', 'password_wait', 'phone_share', 'photo_place', 'privacy', 'recovery_codes', 'settings', 'shell', 'sidebar', 'titlebar'
] as const;

/**
 * What an invitation says, and nothing else: it opens on a phone with one bar of signal. Whole parts, and
 * single words out of the others. It comes with every page, so English leaves the whole parts out of its door file.
 */
export const LIGHT_SECTIONS = ['common', 'first_room', 'join_page', 'password_wait'] as const;
const LIGHT_WORDS = [
	'login.auth.password_placeholder', 'login.auth.show_password', 'login.auth.hide_password', 'login.field_handle',
	'app_page.signout_not_confirmed', 'app_page.signout_not_confirmed_guest',
	// Who can read along, below the field of the small room (lib/firstRoom).
	'privacy.state.server_readable', 'privacy.phone.server_readable', 'privacy.sentence.server_readable',
	'privacy.retention.kept_for', 'privacy.retention.title_duration',
	'privacy.duration.second_one', 'privacy.duration.second_many', 'privacy.duration.minute_one', 'privacy.duration.minute_many',
	'privacy.duration.hour_one', 'privacy.duration.hour_many', 'privacy.duration.day_one', 'privacy.duration.day_many'
];

/** What the opening page tells below the way in. It comes with that page alone (lib/opening/words.ts). */
export const OPENING_SECTIONS = ['opening_story'] as const;

/** What the first set-up of a new server says. It comes with those pages alone (lib/firstSteps/words.ts). */
export const FIRST_SECTIONS = ['first_steps', 'house_rules'] as const;

/** Sections that a page brings in a file of its own, and nobody else says: the app's two parts of a language leave them out. Settings says `house_rules` too. */
export const SECTIONS_OF_ONE_PAGE: readonly string[] = [...OPENING_SECTIONS, 'first_steps'];

export function doorPart<Messages extends object>(all: Messages, sections: readonly string[] = DOOR_SECTIONS): Messages {
	return Object.fromEntries(Object.entries(all).filter(([section]) => sections.includes(section))) as Messages;
}

type Words = Record<string, unknown>;
export function lightPart<Messages extends object>(all: Messages): Messages {
	const light: Words = {};
	for (const path of [...LIGHT_SECTIONS, ...LIGHT_WORDS]) {
		const steps = path.split('.'), last = steps.pop() as string;
		let from = all as Words, to = light;
		for (const step of steps) { from = from[step] as Words; to = (to[step] ??= {}) as Words; }
		to[last] = from[last];
	}
	return light as Messages;
}
