/**
 * The parts of the language files that the sign-in page, an invitation, the opening page and the frame around every page use.
 * A production build ships only these with the first page (the `wabi-door-messages` plugin in
 * vite.config.ts); the whole file follows with the app, see `loadAllMessages`. A whole file is
 * 170 to 250 kB on the line, these parts are about 20.
 *
 * `node scripts/check-first-visit.mjs`, after a build, names a part that is used there and missing here.
 */
export const DOOR_SECTIONS = [
	'app_page', 'calls', 'channel_type', 'common', 'community_roles', 'connection_badge', 'delivery', 'desktop', 'device_keys', 'downtime', 'error_page', 'follow_level', 'guest_closing',
	'join_page', 'jump', 'layout', 'limit_refusal', 'login', 'login_connection', 'lore_viewer', 'main_layout', 'messages', 'outside_link',
	'opening_page', 'owner_recovery', 'panels', 'password_wait', 'phone_share', 'photo_place', 'privacy', 'recovery_codes', 'refused_on_phone', 'settings', 'shell', 'sidebar', 'titlebar', 'voice_rules'
] as const;

export function doorPart<Messages extends object>(all: Messages): Messages {
	return Object.fromEntries(Object.entries(all).filter(([section]) => (DOOR_SECTIONS as readonly string[]).includes(section))) as Messages;
}
