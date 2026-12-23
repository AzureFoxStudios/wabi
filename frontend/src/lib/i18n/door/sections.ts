/**
 * The parts of the language files that the sign-in page and the frame around every page use.
 * A production build ships only these with the first page (the `wabi-door-messages` plugin in
 * vite.config.ts); the whole file follows with the app, see `loadAllMessages`. A whole file is
 * 170 to 250 kB on the line, these parts are about 20.
 *
 * `node scripts/check-first-visit.mjs`, after a build, names a part that is used there and missing here.
 */
export const DOOR_SECTIONS = [
	'app_page', 'calls', 'common', 'community_roles', 'desktop', 'error_page', 'guest_closing', 'host_page', 'layout',
	'login', 'login_connection', 'main_layout', 'outside_link', 'password_wait', 'sidebar', 'titlebar', 'voice_rules'
] as const;

export function doorPart<Messages extends object>(all: Messages): Messages {
	return Object.fromEntries(Object.entries(all).filter(([section]) => (DOOR_SECTIONS as readonly string[]).includes(section))) as Messages;
}
