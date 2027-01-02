export type AddonSectionId =
	| 'chat'
	| 'search'
	| 'navigation'
	| 'identity'
	| 'notifications'
	| 'media'
	| 'appearance'
	| 'utilities'
	| 'spoilers';

/** What a word key says in the person's language. */
export type AddonWords = (key: string) => string;

export interface LocalAddonControlMeta {
	/** Its old name, which the search still knows. */
	label: string;
	/** The name its row shows; none for a control that has no row any more. */
	labelKey?: string;
	section: AddonSectionId;
	terms: string[];
}

export const ADDON_SECTION_IDS: AddonSectionId[] = [
	'chat',
	'search',
	'navigation',
	'identity',
	'notifications',
	'media',
	'appearance',
	'utilities',
	'spoilers'
];

export const LOCAL_ADDON_CONTROL_META: Record<string, LocalAddonControlMeta> = {
	translator_addon: {
		label: 'Translator Assist',
		labelKey: 'utilities.translator_label',
		section: 'utilities',
		terms: ['translate', 'translation', 'language', 'libretranslate']
	},
	chat_aliases: {
		label: 'ChatAliases',
		labelKey: 'utilities.chat_aliases',
		section: 'utilities',
		terms: ['alias', 'slash', 'command', 'replacement']
	},
	chat_filter: {
		label: 'ChatFilter',
		labelKey: 'utilities.chat_filter',
		section: 'utilities',
		terms: ['filter', 'blocked terms', 'censor', 'hide']
	},
	custom_quoter: {
		label: 'CustomQuoter',
		labelKey: 'utilities.custom_quotes',
		section: 'utilities',
		terms: ['quote', 'template', 'copy quote', 'format']
	},
	image_utilities: {
		label: 'ImageUtilities',
		labelKey: 'messages.viewer.reverse_search',
		section: 'media',
		terms: ['image', 'reverse image search', 'lens', 'bing', 'tineye', 'yandex']
	},
	spellcheck: {
		label: 'SpellCheck',
		labelKey: 'addon_chat.spellcheck_label',
		section: 'chat',
		terms: ['spellcheck', 'spelling', 'composer']
	},
	char_counter: {
		label: 'CharCounter',
		labelKey: 'addon_chat.counter_label',
		section: 'chat',
		terms: ['character count', 'counter', 'composer']
	},
	split_large_messages: {
		label: 'SplitLargeMessages',
		labelKey: 'addon_chat.split_label',
		section: 'chat',
		terms: ['split', 'long messages', 'chunk size', 'composer']
	},
	write_upper_case: {
		label: 'WriteUpperCase',
		labelKey: 'addon_chat.capitalize_label',
		section: 'chat',
		terms: ['capitalize', 'sentence case', 'auto-capitalization']
	},
	clickable_mentions: {
		label: 'ClickableMentions',
		labelKey: 'addon_chat.clickable_label',
		section: 'chat',
		terms: ['mentions', 'usernames', 'popout']
	},
	complete_timestamps: {
		label: 'CompleteTimestamps',
		labelKey: 'addon_chat.timestamps_label',
		section: 'chat',
		terms: ['timestamp', 'date', 'time']
	},
	spoiler_all_messages: {
		label: 'HideEverythingBehindSpoilers',
		labelKey: 'addon_spoilers.all_label',
		section: 'spoilers',
		terms: ['spoiler', 'hide', 'every message', 'all servers']
	},
	reveal_all_spoilers: {
		label: 'RevealAllSpoilers',
		labelKey: 'addon_spoilers.reveal_label',
		section: 'spoilers',
		terms: ['spoilers', 'reveal', 'moderation']
	},
	server_spoiler_all: {
		label: 'ServerSpoilerAll',
		labelKey: 'addon_spoilers.server_label',
		section: 'spoilers',
		terms: ['spoiler', 'server', 'hide', 'veil', 'calm']
	},
	server_unspoil_all: {
		label: 'ServerUnspoilAll',
		labelKey: 'addon_spoilers.show_label',
		section: 'spoilers',
		terms: ['unspoil', 'reveal', 'server', 'force reveal']
	},
	better_search_page: {
		label: 'BetterSearchPage',
		labelKey: 'addon_search.pinned_label',
		section: 'search',
		terms: ['search results', 'sticky controls', 'matches']
	},
	google_search_replace: {
		label: 'GoogleSearchReplace',
		labelKey: 'addon_search.web_label',
		section: 'search',
		terms: ['search on web', 'browser search', 'search engine', 'brave', 'duckduckgo', 'bing', 'google']
	},
	hide_muted_categories: {
		label: 'HideMutedCategories',
		labelKey: 'addon_navigation.muted_label',
		section: 'navigation',
		terms: ['muted channels', 'sidebar', 'channel list']
	},
	read_all_notifications_button: {
		label: 'ReadAllNotificationsButton',
		section: 'navigation',
		terms: ['clear unread', 'notifications', 'sidebar']
	},
	better_nsfw_tag: {
		label: 'BetterNsfwTag',
		labelKey: 'addon_navigation.adult_label',
		section: 'navigation',
		terms: ['nsfw', 'warning tag', 'channel list']
	},
	custom_status_presets: {
		label: 'CustomStatusPresets',
		labelKey: 'addon_identity.presets_label',
		section: 'identity',
		terms: ['presence', 'status', 'preset', 'sidebar']
	},
	message_utilities: {
		label: 'MessageUtilities',
		labelKey: 'addon_chat.tools_label',
		section: 'chat',
		terms: ['message actions', 'hover actions', 'quick tools']
	},
	quick_mention: {
		label: 'QuickMention',
		labelKey: 'context_menu.quick_mention',
		section: 'chat',
		terms: ['mention', 'message actions', 'quick action']
	},
	personal_pins: {
		label: 'PersonalPins',
		labelKey: 'addon_chat.pins_label',
		section: 'chat',
		terms: ['pins', 'messages', 'local pins']
	},
	show_connections: {
		label: 'ShowConnections',
		labelKey: 'addon_identity.connections_label',
		section: 'identity',
		terms: ['profile', 'connections', 'links', 'handles']
	},
	user_notes: {
		label: 'UserNotes',
		labelKey: 'addon_identity.notes_label',
		section: 'identity',
		terms: ['notes', 'private notes', 'profile']
	},
	friend_notifications: {
		label: 'FriendNotifications',
		labelKey: 'addon_alerts.label',
		section: 'notifications',
		terms: ['presence alerts', 'desktop notifications', 'friends']
	},
	better_friend_list: {
		label: 'BetterFriendList',
		labelKey: 'addon_navigation.people_label',
		section: 'navigation',
		terms: ['friend list', 'sort', 'filter', 'right panel']
	},
	emoji_statistics: {
		label: 'EmojiStatistics',
		labelKey: 'media_addon.emoji_stats_label',
		section: 'media',
		terms: ['emoji', 'inventory', 'statistics', 'categories']
	},
	remove_nicknames: {
		label: 'RemoveNicknames',
		labelKey: 'addon_identity.hide_nicknames_label',
		section: 'identity',
		terms: ['nicknames', 'account names', 'display names']
	},
	local_nicknames: {
		label: 'LocalNicknames',
		labelKey: 'addon_identity.local_nicknames_label',
		section: 'identity',
		terms: ['nicknames', 'private nicknames', 'display names']
	},
	spotify_controls: {
		label: 'SpotifyControls',
		labelKey: 'media_addon.spotify_label',
		section: 'media',
		terms: ['spotify', 'music', 'track', 'playlist']
	},
	staff_tag: {
		label: 'StaffTag',
		labelKey: 'addon_identity.staff_tag_label',
		section: 'identity',
		terms: ['staff', 'moderator', 'admin', 'role']
	},
	top_role_everywhere: {
		label: 'TopRoleEverywhere',
		labelKey: 'addon_identity.top_role_label',
		section: 'identity',
		terms: ['top role', 'badge', 'role']
	},
	timed_theme_mode: {
		label: 'TimedLightDarkMode',
		labelKey: 'as.timed_label',
		section: 'appearance',
		terms: ['theme', 'light mode', 'dark mode', 'schedule']
	},
	name_styles: {
		label: 'Name Styles',
		labelKey: 'as.name_styles',
		section: 'appearance',
		terms: ['name', 'nametag', 'username', 'gradient', 'profile', 'plain']
	},
	unicode_emojis: {
		label: 'UnicodeEmojis',
		labelKey: 'addon_chat.shortcodes_label',
		section: 'chat',
		terms: ['emoji', 'unicode', 'shortcode', 'openmoji']
	},
	gif_captioner: {
		label: 'GifCaptioner',
		labelKey: 'media_addon.gif_label',
		section: 'media',
		terms: ['gif', 'caption', 'media']
	},
	zip_preview: {
		label: 'ZipPreview',
		labelKey: 'media_addon.zip_label',
		section: 'media',
		terms: ['zip', 'archive', 'preview', 'attachments']
	},
	more_quick_reacts: {
		label: 'MoreQuickReacts',
		labelKey: 'media_addon.more_reacts_label',
		section: 'media',
		terms: ['quick reacts', 'reactions', 'emoji shortcuts']
	}
};

export function tokenizeAddonSearchQuery(value: string): string[] {
	return value
		.toLowerCase()
		.trim()
		.split(/\s+/)
		.filter(Boolean);
}

export function addonControlMatches(
	controlId: string,
	searchTokens: string[],
	isAvailable: (controlId: string) => boolean,
	say: AddonWords
): boolean {
	const meta = LOCAL_ADDON_CONTROL_META[controlId];
	if (!meta || !isAvailable(controlId)) return false;
	if (searchTokens.length === 0) return true;
	const haystack = [meta.label, meta.section, ...meta.terms, meta.labelKey ? say(meta.labelKey) : '', say(`addon_kinds.${meta.section}`)].join(' ').toLowerCase();
	return searchTokens.every((token) => haystack.includes(token));
}
