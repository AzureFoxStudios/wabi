/**
 * The Settings frame model (design contract §8.9): which pages exist, how the nav groups them,
 * what each page's scope note says, where an outside request lands, and what "Search settings"
 * can find. Settings.svelte renders this; the tests pin it.
 */

import type { Translate } from '$lib/i18n/translate';

export type SettingsTab =
	| 'profile'
	| 'privacy'
	| 'notifications'
	| 'appearance'
	| 'chat'
	| 'layout'
	| 'accessibility'
	| 'keyboard'
	| 'audio'
	| 'desktop'
	| 'games'
	| 'addons'
	| 'emojis'
	| 'storage'
	| 'my_ai'
	| 'admin'
	| 'about';

/** Values other surfaces may ask Settings to open (MainLayout, wabi:open-settings, the phone's
 *  You page, which opens Appearance and Privacy & security directly). */
export type SettingsRequest = 'profile' | 'server' | 'notifications' | 'audio' | 'addons' | 'admin' | 'appearance' | 'chat' | 'layout' | 'accessibility' | 'desktop' | 'privacy' | 'keyboard';

export type SettingsIcon =
	| 'user'
	| 'shield'
	| 'bell'
	| 'palette'
	| 'chat'
	| 'sidebarRight'
	| 'monitor'
	| 'accessibility'
	| 'keyboard'
	| 'headphones'
	| 'gamepad'
	| 'puzzle'
	| 'smile'
	| 'database'
	| 'key'
	| 'bot'
	| 'info';

export interface SettingsPage {
	id: SettingsTab;
	/** Locale key of the nav label and page title. */
	labelKey: string;
	/** English label, used by search and as the fallback when the key is missing. */
	label: string;
	icon: SettingsIcon;
	adminOnly?: boolean;
	/** Only the installed desktop app has these choices. */
	desktopOnly?: boolean;
	/** Only for a registered member, who can have an AI of their own. */
	keeperOnly?: boolean;
}

/** What this app and this person have besides the pages everybody has. */
export interface ExtraPages {
	desktopApp?: boolean;
	canKeepAi?: boolean;
	/** A phone leaves out rows that do nothing there. */
	phone?: boolean;
}

export interface SettingsNavGroup {
	id: 'account' | 'device' | 'community';
	/** Kicker text; the community group is named after the community. */
	label: string;
	pages: SettingsPage[];
}

const PAGES: Record<SettingsTab, SettingsPage> = {
	profile: { id: 'profile', labelKey: 'settings.tabs.profile', label: 'Profile', icon: 'user' },
	privacy: { id: 'privacy', labelKey: 'settings.tabs.privacy', label: 'Privacy & security', icon: 'shield' },
	notifications: { id: 'notifications', labelKey: 'settings.tabs.notifications', label: 'Notifications', icon: 'bell' },
	appearance: { id: 'appearance', labelKey: 'settings.tabs.appearance', label: 'Appearance', icon: 'palette' },
	chat: { id: 'chat', labelKey: 'settings.tabs.chat', label: 'Chat & uploads', icon: 'chat' },
	layout: { id: 'layout', labelKey: 'settings.tabs.layout', label: 'Layout & panels', icon: 'sidebarRight' },
	accessibility: { id: 'accessibility', labelKey: 'settings.tabs.accessibility', label: 'Accessibility', icon: 'accessibility' },
	keyboard: { id: 'keyboard', labelKey: 'settings.tabs.keyboard', label: 'Keyboard', icon: 'keyboard' },
	audio: { id: 'audio', labelKey: 'settings.tabs.audio', label: 'Audio & video', icon: 'headphones' },
	desktop: { id: 'desktop', labelKey: 'settings.tabs.desktop', label: 'Desktop app', icon: 'monitor', desktopOnly: true },
	games: { id: 'games', labelKey: 'settings.tabs.games', label: 'Games', icon: 'gamepad' },
	addons: { id: 'addons', labelKey: 'settings.tabs.addons', label: 'Add-ons', icon: 'puzzle' },
	emojis: { id: 'emojis', labelKey: 'settings.tabs.emojis', label: 'Emojis', icon: 'smile' },
	storage: { id: 'storage', labelKey: 'settings.tabs.storage', label: 'Storage', icon: 'database' },
	my_ai: { id: 'my_ai', labelKey: 'settings.tabs.my_ai', label: 'My AI', icon: 'bot', keeperOnly: true },
	admin: { id: 'admin', labelKey: 'settings.tabs.admin', label: 'Admin', icon: 'key', adminOnly: true },
	about: { id: 'about', labelKey: 'settings.tabs.about', label: 'About', icon: 'info' }
};

export const SETTINGS_PAGES: Readonly<Record<SettingsTab, SettingsPage>> = PAGES;

/** About lives in the nav foot with Sign out, below the groups. */
export const FOOT_PAGE = PAGES.about;

/**
 * How it looks and behaves here comes first (the look, chat, the layout, then the ways to see, press
 * and hear it), then the app itself and what is added to it. What this device keeps of the chat
 * history is this device's, not the community's.
 */
export function settingsNavGroups(communityName: string, canManageAdmin: boolean, extra: ExtraPages = {}): SettingsNavGroup[] {
	const allowed = (page: SettingsPage) => (!page.adminOnly || canManageAdmin) && (!page.desktopOnly || extra.desktopApp) && (!page.keeperOnly || extra.canKeepAi);
	return [
		{ id: 'account', label: 'Account', pages: [PAGES.profile, PAGES.privacy, PAGES.notifications] },
		{ id: 'device', label: 'This device', pages: [PAGES.appearance, PAGES.chat, PAGES.layout, PAGES.accessibility, PAGES.keyboard, PAGES.audio, PAGES.desktop, PAGES.addons, PAGES.games, PAGES.storage].filter(allowed) },
		{
			id: 'community',
			label: communityName.trim() || 'This community',
			pages: [PAGES.emojis, PAGES.my_ai, PAGES.admin].filter(allowed)
		}
	];
}

/** Every page a person can open, in nav order (foot last). */
export function settingsTabOrder(canManageAdmin: boolean, extra: ExtraPages = {}): SettingsTab[] {
	return [...settingsNavGroups('', canManageAdmin, extra).flatMap((group) => group.pages.map((page) => page.id)), FOOT_PAGE.id];
}

export interface SettingsPart {
	id: string;
	/** Locale key of its name in the strip. */
	labelKey: string;
}

/**
 * A page that holds more than about a screen, on several subjects, is cut into parts: a strip under its name
 * says which there are and which one is open, and one shows at a time. The first is where the page opens.
 * A long page that is one list with its own search box folds its groups instead (SettingsFold.svelte).
 */
export const SETTINGS_PARTS: Partial<Record<SettingsTab, readonly SettingsPart[]>> = {
	profile: [
		{ id: 'about', labelKey: 'settings.parts.about_you' },
		{ id: 'look', labelKey: 'settings.parts.look' },
		{ id: 'account', labelKey: 'settings.parts.account' }
	],
	privacy: [
		{ id: 'messages', labelKey: 'settings.parts.messages' },
		{ id: 'files', labelKey: 'settings.parts.files' },
		{ id: 'device', labelKey: 'settings.parts.device' }
	],
	appearance: [
		{ id: 'theme', labelKey: 'settings.parts.theme' },
		{ id: 'reading', labelKey: 'settings.parts.reading' },
		{ id: 'people', labelKey: 'settings.parts.people' },
		{ id: 'effects', labelKey: 'settings.parts.effects' }
	]
};

/** The part to show: the one opened before, else the page's first. */
export function openPartId(page: SettingsTab, opened: Partial<Record<SettingsTab, string>>): string | null {
	const parts = SETTINGS_PARTS[page];
	if (!parts) return null;
	return parts.find((part) => part.id === opened[page])?.id ?? parts[0].id;
}

/**
 * Where an outside request opens. The old "Server" page held this device's location and
 * bandwidth-sharing choices, which now live under Privacy & security.
 */
export function resolveSettingsRequest(request: SettingsRequest | string | null | undefined): SettingsTab | null {
	if (!request) return null;
	if (request === 'server') return 'privacy';
	return request in PAGES ? (request as SettingsTab) : null;
}

export const DEVICE_SCOPE_NOTE = 'Saved on this device · not shared';

/**
 * Appearance for a signed-in account names what the header can say truthfully for the whole
 * page: the theme (and its tuning) and an uploaded chat background image are saved to the account
 * (saveThemePreferences, persistBackgroundImageSetting). It makes no claim about "the rest".
 * Short enough to sit beside the page title at the 1040 dialog.
 */
export const APPEARANCE_ACCOUNT_SCOPE_NOTE = 'Theme and background image follow your account';

/**
 * The Layout page's one-line locality hint, signed in: the rows of a THIS DEVICE page that
 * follow the account instead. Navigation side and the desktop app's layout presets live in the
 * workspace layout that queuePersist also PUTs to /api/user/layout (the newer copy wins when
 * another device loads), and the server rail's density and side sit in the same account container
 * (railLayout.ts). Open to, Visible navigation, Panels pinned side by side and Peek a side panel
 * stay in this browser, as the page's nav group says. Signed out nothing leaves the device, which
 * the page header says instead (settingsScopeNote), so there is no line.
 */
export function layoutScopeHint(signedIn: boolean, layoutPresets: boolean, t?: Translate): string {
	if (!signedIn) return '';
	return layoutPresets
		? (t?.('locality.scope_layout_presets') ?? 'Navigation side, the server rail and layout presets follow your account.')
		: (t?.('locality.scope_layout') ?? 'Navigation side and the server rail follow your account.');
}

/**
 * The header's scope note (§9.3), said once for the whole page: device pages say they stay here,
 * community pages say who sees them. Pages that mix both, or describe rather than store, have
 * none and say it in their sections instead (Notifications keeps sounds here, but its push
 * choices are account switches that reach every device on the account).
 */
export function settingsScopeNote(tab: SettingsTab, communityName: string, signedIn = false, t?: Translate): string {
	const community = communityName.trim() || (t?.('locality.this_community') ?? 'this community');
	const values = { community };
	const device = t?.('locality.scope_device') ?? DEVICE_SCOPE_NOTE;
	switch (tab) {
		case 'appearance':
			return signedIn ? (t?.('locality.scope_appearance') ?? APPEARANCE_ACCOUNT_SCOPE_NOTE) : device;
		case 'layout':
			// Signed in, some of its rows follow the account and the page says which (layoutScopeHint).
			return signedIn ? '' : device;
		case 'chat':
		case 'accessibility':
		case 'audio':
		case 'desktop':
		case 'addons':
			return device;
		case 'profile':
			// The page also holds the password and payment references, which members never see,
			// so the note names what they do see.
			return t?.('locality.scope_profile', { values }) ?? `Your profile is visible to members of ${community}`;
		case 'admin':
			return t?.('locality.scope_admin', { values }) ?? `Changes here apply to everyone in ${community}`;
		case 'emojis':
			return t?.('locality.scope_community', { values }) ?? `Visible to members of ${community}`;
		default:
			return '';
	}
}

// ---------------------------------------------------------------------------- landing on a row

/**
 * What a search jump focuses inside the row it lands on, best first: the checked option of a
 * segmented control or radio group (never an unchecked key, where one Space press would change
 * the setting), then the row's tab stop, then its first enabled control.
 */
export const ROW_FOCUS_SELECTORS = [
	'[role="radio"][aria-checked="true"]',
	'[tabindex="0"]',
	'button:not([tabindex="-1"]):not(:disabled), input:not([type="hidden"]):not([tabindex="-1"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]'
] as const;

export function rowFocusTarget<T>(row: { querySelector(selector: string): T | null }): T | null {
	for (const selector of ROW_FOCUS_SELECTORS) {
		const found = row.querySelector(selector);
		if (found) return found;
	}
	return null;
}

/**
 * The page scroller's scrollTop that centres a row in it (rects in viewport pixels). Only the
 * page column scrolls: scrollIntoView would also scroll the clipped dialog frame around it.
 */
export function centeredScrollTop(
	scroller: { scrollTop: number; top: number; height: number; scrollHeight: number },
	row: { top: number; height: number }
): number {
	const offset = row.top - scroller.top - Math.max(0, (scroller.height - row.height) / 2);
	const max = Math.max(0, scroller.scrollHeight - scroller.height);
	return Math.min(max, Math.max(0, Math.round(scroller.scrollTop + offset)));
}

// ---------------------------------------------------------------------------- layout

/** "Panels pinned side by side": every limit the layout store accepts (1…max). */
export function dockLimitOptions(max: number): Array<{ value: string; label: string }> {
	return Array.from({ length: Math.max(1, Math.floor(max)) }, (_, index) => {
		const count = index + 1;
		return { value: String(count), label: count === 1 ? '1 panel' : `${count} panels` };
	});
}

// ---------------------------------------------------------------------------- search

export interface SettingsSearchEntry {
	tab: SettingsTab;
	/** The row or section label in English: what somebody from an English guide types, in any language. */
	label: string;
	/** Its words on the page, in the language of the app. The row is looked up there by them. */
	labelKey: string;
	/** Not on the page of a phone. */
	computer?: boolean;
	/** Other words people use for it. */
	keywords?: string[];
	/** The part of the page it is in, on a page that has them (SETTINGS_PARTS). */
	part?: string;
}

/**
 * What "Search settings" can find. Each entry uses the words of a row or section on its page,
 * so choosing a result can scroll to it; keywords catch other (English) words for the same thing.
 */
export const SETTINGS_SEARCH_INDEX: SettingsSearchEntry[] = [
	// Account
	{ tab: 'profile', part: 'about', label: 'Display name', labelKey: 'settings.sections.display_name', keywords: ['name', 'nickname'] },
	{ tab: 'profile', part: 'look', label: 'Profile picture', labelKey: 'settings.sections.profile_picture', keywords: ['avatar', 'photo', 'picture'] },
	{ tab: 'profile', part: 'look', label: 'Banner', labelKey: 'profile_settings.banner', keywords: ['header image', 'cover'] },
	{ tab: 'profile', part: 'about', label: 'Status message', labelKey: 'profile_settings.status_message', keywords: ['status', 'custom status'] },
	{ tab: 'profile', part: 'about', label: 'About me', labelKey: 'user.popout.about_me', keywords: ['bio', 'description'] },
	{ tab: 'profile', part: 'account', label: 'Password', labelKey: 'login.auth.password_placeholder', keywords: ['change password', 'account', 'sign in'] },
	{ tab: 'privacy', part: 'messages', label: 'Privacy & security', labelKey: 'settings.tabs.privacy', keywords: ['encryption', 'server-readable', 'who can read', 'privacy'] },
	{ tab: 'privacy', part: 'files', label: 'Take the place out of photos I send', labelKey: 'photo_place.label', keywords: ['location', 'gps', 'exif', 'metadata', 'photo', 'video', 'camera'] },
	{ tab: 'privacy', part: 'files', label: 'Add to gallery from private conversations', labelKey: 'settings.private_gallery.label', keywords: ['gallery', 'dm', 'private', 'encrypted', 'images'] },
	{ tab: 'privacy', part: 'files', label: 'Direct file offers', labelKey: 'file_offers.title', keywords: ['file', 'transfer', 'send file', 'friends', 'peer to peer'] },
	{ tab: 'privacy', part: 'device', label: 'Directions GPS', labelKey: 'device_sharing.directions_gps', keywords: ['location', 'gps', 'directions'] },
	{ tab: 'privacy', part: 'device', label: 'Boost this server', labelKey: 'volunteer_boost.title', keywords: ['bandwidth', 'volunteer', 'relay', 'network address'] },
	{ tab: 'notifications', label: 'Notifications', labelKey: 'notif.desktop_label', keywords: ['alerts', 'desktop notifications', 'push'] },
	{ tab: 'notifications', label: 'Notification sound', labelKey: 'notif.sound_label', keywords: ['sound', 'chime', 'volume'] },
	{ tab: 'notifications', label: 'Message preview', labelKey: 'notif.preview_label', keywords: ['preview', 'notification text'] },
	{ tab: 'notifications', label: 'Mentions and previews', labelKey: 'notif.mentions_title', keywords: ['@everyone', '@here', 'role mentions'] },
	{ tab: 'notifications', label: 'Ringtone', labelKey: 'notif.ringtone_label', keywords: ['call sound', 'ring'] },
	// This device
	{ tab: 'appearance', part: 'theme', label: 'Theme', labelKey: 'settings.appearance.theme', keywords: ['color', 'colour', 'dark mode', 'light mode', 'thai', 'more themes'] },
	{ tab: 'appearance', part: 'reading', label: 'Text size', labelKey: 'settings.appearance.text_size', keywords: ['font size', 'zoom', 'scale', 'bigger text'] },
	{ tab: 'appearance', part: 'reading', label: 'Message density', labelKey: 'settings.appearance.density', keywords: ['compact', 'cozy', 'spacing'] },
	{ tab: 'appearance', part: 'reading', label: 'Your messages on the right', labelKey: 'settings.appearance.own_right', keywords: ['align', 'bubbles', 'own messages'] },
	{ tab: 'appearance', part: 'reading', label: 'Reduce motion', labelKey: 'settings.appearance.reduce_motion', keywords: ['animation', 'motion', 'movement'] },
	{ tab: 'appearance', part: 'reading', label: 'Language', labelKey: 'settings.language', keywords: ['locale', 'translation', 'english', 'español', 'ไทย'] },
	{ tab: 'appearance', part: 'people', label: 'Chat background', labelKey: 'chat_bg.title', keywords: ['backdrop', 'wallpaper', 'background image', 'scene'] },
	{ tab: 'chat', label: 'Avatars in chat', labelKey: 'appset.avatars', keywords: ['profile pictures', 'avatars'] },
	{ tab: 'chat', label: 'Send button', labelKey: 'appset.send_button', computer: true, keywords: ['composer'] },
	{ tab: 'chat', label: 'Deletion timer', labelKey: 'appset.deletion_timer', keywords: ['expiry', 'countdown', 'retention'] },
	{ tab: 'layout', label: 'Open to', labelKey: 'appset.open_to', keywords: ['start page', 'opening', 'home'] },
	{ tab: 'layout', label: 'Panels pinned side by side', labelKey: 'appset.dock_limit', computer: true, keywords: ['dock', 'right panel', 'pins'] },
	{ tab: 'layout', label: 'Peek a side panel', labelKey: 'appset.peek', computer: true, keywords: ['peek', 'hover', 'rail', 'stub'] },
	{ tab: 'layout', label: 'Keep panels inline', labelKey: 'appset.keep_inline', computer: true, keywords: ['window', 'pop-out', 'detach', 'floating', 'new window'] },
	{ tab: 'layout', label: 'Server rail', labelKey: 'appset.rail_density', computer: true, keywords: ['servers', 'rail density', 'rail side'] },
	{ tab: 'chat', label: 'Video compression', labelKey: 'appset.video_comp', keywords: ['upload', 'video quality'] },
	{ tab: 'appearance', part: 'people', label: 'Show profile decorations', labelKey: 'appset.show_decorations', keywords: ['cosmetics', 'nameplates', 'styled names', 'banners'] },
	{ tab: 'appearance', part: 'theme', label: 'Customize theme', labelKey: 'appset.customize_theme', keywords: ['custom theme', 'colors', 'panel colors', 'import theme'] },
	{ tab: 'appearance', part: 'people', label: 'One font for every name', labelKey: 'uniform_font.title', keywords: ['uniform font', 'name font', 'username font'] },
	{ tab: 'appearance', part: 'theme', label: 'Theme background', labelKey: 'appset.scenery', keywords: ['moving background', 'background effects', 'ambient', 'animated background', 'scenery', 'still', 'plain', 'simple', 'rain'] },
	{ tab: 'appearance', part: 'theme', label: 'Start over', labelKey: 'appset.start_over', keywords: ['reset theme', 'default theme', 'undo'] },
	{ tab: 'appearance', part: 'effects', label: 'Old monitor', labelKey: 'crt.heading', keywords: ['crt', 'scanlines', 'distortion'] },
	{ tab: 'appearance', part: 'effects', label: 'Pointer effects', labelKey: 'feeler.heading', keywords: ['cursor', 'mouse', 'trail', 'feelers'] },
	{ tab: 'appearance', part: 'effects', label: 'Upload animation', labelKey: 'upload_arrival.title', keywords: ['loading', 'progress', 'black and white', 'uploading'] },
	{ tab: 'appearance', part: 'effects', label: 'How new posts, pages and pictures come in', labelKey: 'project_news.set_style', keywords: ['animation', 'project', 'discussion', 'forum', 'wiki', 'gallery', 'write', 'drop', 'flip', 'sound'] },
	{ tab: 'accessibility', label: 'Text size', labelKey: 'a11y.text_size', keywords: ['interface scale', 'zoom', 'larger'] },
	{ tab: 'accessibility', label: 'Color assist', labelKey: 'a11y.color_assist', keywords: ['colour assist', 'saturation', 'contrast', 'filters'] },
	{ tab: 'accessibility', label: 'Reduce motion', labelKey: 'a11y.reduce_motion', keywords: ['animation', 'vestibular'] },
	{ tab: 'accessibility', label: 'Motion polish', labelKey: 'a11y.motion_polish', keywords: ['transitions', 'animation preset', 'speed'] },
	{ tab: 'accessibility', label: 'Simple animations', labelKey: 'appset.simple_anim', keywords: ['performance', 'spring', 'slow', 'older device'] },
	{ tab: 'accessibility', label: 'Name colors', labelKey: 'a11y.name_colors', keywords: ['role colors', 'role colours', 'usernames'] },
	{ tab: 'keyboard', label: 'Keyboard shortcuts', labelKey: 'settings.keyboard.title', keywords: ['hotkeys', 'keybindings', 'key bindings', 'shortcuts', 'keys', 'keyboard', 'ctrl', 'command'] },
	{ tab: 'audio', label: 'Microphone', labelKey: 'audio_settings.microphone', keywords: ['input', 'mic', 'push to talk', 'voice activity'] },
	{ tab: 'audio', label: 'Camera', labelKey: 'calls.camera', keywords: ['video', 'webcam'] },
	{ tab: 'audio', label: 'Noise suppression', labelKey: 'audio_settings.noise_suppression', keywords: ['echo', 'noise', 'gain'] },
	{ tab: 'audio', label: 'Test your microphone', labelKey: 'audio_settings.test_mic_label', keywords: ['mic test', 'hear myself', 'input level'] },
	{ tab: 'audio', label: 'Place voices around you', labelKey: 'audio_settings.place_voices', keywords: ['spatial audio', 'headphones', '3d sound'] },
	{ tab: 'audio', label: 'Screen share resolution', labelKey: 'audio_settings.screen_res', keywords: ['screen share', 'bitrate', 'media quality'] },
	{ tab: 'audio', label: 'Show connection details during calls', labelKey: 'calls.show_connection_details', keywords: ['connection', 'ping', 'diagnostics', 'troubleshooting'] },
	{ tab: 'desktop', label: 'Quit when window is closed', labelKey: 'titlebar.quit_when_closed', keywords: ['close', 'tray', 'background', 'exit'] },
	{ tab: 'desktop', label: 'Interface zoom', labelKey: 'settings.desktop.zoom', keywords: ['scale', 'bigger', 'smaller'] },
	{ tab: 'desktop', label: 'Check for updates', labelKey: 'titlebar.check_updates', keywords: ['update', 'version', 'upgrade'] },
	{ tab: 'desktop', label: 'Get development builds', labelKey: 'titlebar.dev_builds', keywords: ['beta', 'dev channel', 'nightly'] },
	{ tab: 'desktop', label: 'Open logs folder', labelKey: 'titlebar.open_logs', keywords: ['logs', 'diagnostics', 'bug report'] },
	{ tab: 'games', label: 'Games', labelKey: 'settings.tabs.games', keywords: ['steam', 'game board'] },
	{ tab: 'addons', label: 'Add-ons', labelKey: 'settings.tabs.addons', keywords: ['plugins', 'sheets', 'present', 'extensions'] },
	{ tab: 'storage', label: 'Chat history', labelKey: 'storage.archiveBoundary.title', keywords: ['storage', 'offline', 'archive', 'export'] },
	// Community
	{ tab: 'emojis', label: 'Custom emojis', labelKey: 'emoji_tab.custom_title', keywords: ['emoji', 'stickers', 'upload emoji'] },
	{ tab: 'my_ai', label: 'My AI', labelKey: 'settings.tabs.my_ai', keywords: ['bot', 'assistant', 'artificial intelligence', 'connect', 'claude', 'codex', 'chatgpt', 'mcp'] },
	{ tab: 'admin', label: 'Admin', labelKey: 'settings.tabs.admin', keywords: ['administration', 'dashboard', 'roles', 'moderation', 'branding'] },
	{ tab: 'about', label: 'About', labelKey: 'settings.tabs.about', keywords: ['version', 'build', 'licence', 'license'] },
	{ tab: 'about', label: "What's new", labelKey: 'whats_new.title', keywords: ['changelog', 'change log', 'changes', 'release notes', 'updates'] }
];

export interface SettingsSearchResult extends Omit<SettingsSearchEntry, 'labelKey'> {
	destination?: boolean;
	/** Title of the page the result opens. */
	pageLabel: string;
	/** Found in the page's own search box: what to type there, and how many it finds (settingsLongLists.ts). */
	within?: string;
	count?: number;
	/** A theme by its name: its card is brought into view, folded away or not. */
	theme?: string;
}

/** The words for a key in the language of the app, or the English ones while there are none. */
function inWords(translate: ((key: string) => string) | undefined, key: string, english: string): string {
	const words = translate?.(key);
	return words && words !== key ? words : english;
}

/** How well a row's words fit what was typed: whole, its start, the start of a word, somewhere in it. */
function fits(words: string, needle: string): number {
	const label = normalize(words);
	if (label === needle) return 5;
	if (label.startsWith(needle)) return 4;
	if (label.split(' ').some((word) => word.startsWith(needle))) return 3;
	return label.includes(needle) ? 2 : 0;
}

function normalize(text: string): string {
	return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Results for a query, best first: a label that starts with it, then a label word that starts
 * with it, then a keyword or page name that contains it. Pages that are not for this person are left out.
 * With `translate`, results carry the words on the page; the English ones are found too.
 */
export function searchSettings(
	query: string, canManageAdmin: boolean, limit = 8, extra: ExtraPages = {}, translate?: (key: string) => string
): SettingsSearchResult[] {
	const needle = normalize(query);
	if (!needle) return [];
	const allowed = new Set(settingsTabOrder(canManageAdmin, extra));
	const scored: Array<{ result: SettingsSearchResult; score: number; order: number }> = [];
	SETTINGS_SEARCH_INDEX.forEach(({ labelKey, ...entry }, order) => {
		if (!allowed.has(entry.tab) || (entry.computer && extra.phone)) return;
		const page = PAGES[entry.tab];
		const label = inWords(translate, labelKey, entry.label);
		const pageLabel = inWords(translate, page.labelKey, page.label);
		let score = Math.max(fits(label, needle), fits(entry.label, needle));
		if (!score && [...(entry.keywords ?? []), page.label, pageLabel].some((word) => normalize(word).includes(needle))) score = 1;
		if (score) scored.push({ result: { ...entry, label, pageLabel }, score, order });
	});
	scored.sort((a, b) => b.score - a.score || a.order - b.order);
	return scored.slice(0, limit).map((item) => item.result);
}

// ---------------------------------------------------------------------------- text size

/** Text size keys on Appearance (§8.9) and the wider set on Accessibility. */
export const APPEARANCE_TEXT_SIZES = [0.9, 1, 1.12, 1.25] as const;
export const ACCESSIBILITY_TEXT_SIZES = [0.9, 1, 1.12, 1.25, 1.5] as const;

export interface TextSizeOption {
	value: number;
	label: string;
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

/**
 * Seg options for the interface scale. A saved value that is not one of the keys (the older
 * slider allowed any step) is added in order, so the control always shows the real setting.
 */
export function textSizeOptions(current: number, keys: readonly number[]): TextSizeOption[] {
	const values = [...keys];
	if (Number.isFinite(current) && !values.some((value) => Math.abs(value - current) < 0.005)) values.push(current);
	return values.sort((a, b) => a - b).map((value) => ({ value, label: percent(value) }));
}

/** The key equal to `current` (within rounding), or `current` itself when it is extra. */
export function textSizeValue(current: number, options: TextSizeOption[]): number {
	return options.find((option) => Math.abs(option.value - current) < 0.005)?.value ?? current;
}

/** Find a page or part by the words on its tab, in the current language.
 * Build from the same allowed pages as the rail so role changes apply immediately. */
export function searchDestinations(
	query: string, admin: boolean, extra: ExtraPages, translate: (key: string) => string
): SettingsSearchResult[] {
	const needle = normalize(query);
	if (!needle) return [];
	const hits: SettingsSearchResult[] = [];
	for (const tab of settingsTabOrder(admin, extra)) {
		const page = PAGES[tab];
		const pageLabel = inWords(translate, page.labelKey, page.label);
		if (normalize(pageLabel).startsWith(needle)) {
			hits.push({ tab, label: pageLabel, pageLabel, destination: true });
		}
		for (const part of SETTINGS_PARTS[tab] ?? []) {
			const label = translate(part.labelKey);
			if (label && label !== part.labelKey && normalize(label).startsWith(needle)) {
				hits.push({ tab, label, part: part.id, pageLabel, destination: true });
			}
		}
	}
	return hits.sort((a, b) => Number(normalize(b.label) === needle) - Number(normalize(a.label) === needle)).slice(0, 3);
}
