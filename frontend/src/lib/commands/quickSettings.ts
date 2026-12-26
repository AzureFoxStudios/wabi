/**
 * The settings people change often, or in the middle of something, each with one command:
 * "/density -compact", "/sound 40", "/mute". This file is the list: names, choices and the page a
 * bare command opens. quickSettingAccess.ts reads and saves the values.
 *
 * Not here on purpose: anything that needs care (passwords, sign-in, recovery codes, deleting,
 * permissions) and anything set once. "/settings <page>" opens the page for those.
 */
import type { SettingsTab } from '$lib/components/settings/settingsFrame';
import { getAvailableLocales } from '$lib/i18n';

export interface QuickChoice {
	/** What is typed after the dash. */
	name: string;
	value: string;
	/** Locale key of the words for it, the ones its Settings page uses where it has some. */
	label?: string;
	/** Words that are the same in every language ("1080p", "ไทย"), in place of `label`. */
	text?: string;
	/** Other words for the same choice. */
	also?: string[];
}

export interface QuickSetting {
	page: SettingsTab;
	/** Locale key of the setting's name on its page. */
	label: string;
	/** For the list of commands, in English like the rest of that list. */
	about: string;
	example: string;
	also?: string[];
	choices: () => QuickChoice[];
	/** The command also takes a volume from 0 to 100, which is this setting. */
	volume?: { label: string };
}

const list = (choices: QuickChoice[]) => () => choices;
const ON_OFF = list([
	{ name: 'on', value: 'on', label: 'audio_settings.on' },
	{ name: 'off', value: 'off', label: 'audio_settings.off' }
]);
const LEFT_RIGHT = list([
	{ name: 'left', value: 'left', label: 'panels.left' },
	{ name: 'right', value: 'right', label: 'panels.right' }
]);
const LANGUAGE_NAMES: Record<string, string> = { en: 'english', es: 'spanish', th: 'thai' };

export const QUICK_SETTINGS = {
	// ---- how it looks
	density: {
		page: 'appearance', label: 'settings.appearance.density', about: 'Space between messages', example: '-compact',
		choices: list([
			{ name: 'cozy', value: 'cozy', label: 'settings.appearance.cozy', also: ['cosy'] },
			{ name: 'compact', value: 'compact', label: 'settings.appearance.compact' }
		])
	},
	align: {
		page: 'appearance', label: 'settings.appearance.own_right', about: 'Your own messages on the left or right', example: '-right',
		choices: list([
			{ name: 'left', value: 'off', label: 'audio_settings.off' },
			{ name: 'right', value: 'on', label: 'audio_settings.on' }
		])
	},
	avatars: {
		page: 'chat', label: 'appset.avatars', about: 'Whose pictures show in chat', example: '-others',
		choices: list([
			{ name: 'everyone', value: 'all', label: 'panels.everyone', also: ['all', 'on'] },
			{ name: 'others', value: 'user', label: 'appset.avatars_others' },
			{ name: 'none', value: 'off', label: 'wb.pattern_none', also: ['off'] }
		])
	},
	names: {
		page: 'accessibility', label: 'a11y.name_colors', about: 'Colored names in chat', example: '-dot',
		choices: list([
			{ name: 'colored', value: 'full', label: 'a11y.name_colored', also: ['color', 'colour', 'coloured', 'on'] },
			{ name: 'dot', value: 'dot', label: 'a11y.name_dot' },
			{ name: 'plain', value: 'off', label: 'a11y.off', also: ['off'] }
		])
	},
	motion: {
		page: 'accessibility', label: 'settings.appearance.reduce_motion', about: 'Less movement on screen', example: '-reduced',
		choices: list([
			{ name: 'reduced', value: 'on', label: 'audio_settings.on', also: ['less', 'reduce', 'off'] },
			{ name: 'full', value: 'off', label: 'audio_settings.off', also: ['normal', 'on'] }
		])
	},
	language: {
		page: 'appearance', label: 'settings.language', about: 'The language Wabi is in', example: '-thai', also: ['lang'],
		choices: () => getAvailableLocales().map(({ code, label }) => ({ name: LANGUAGE_NAMES[code] ?? code, value: code, text: label, also: [code, label] }))
	},
	sidebar: {
		page: 'layout', label: 'appset.nav_side', about: 'Which side the rooms are on', example: '-right',
		choices: LEFT_RIGHT
	},
	rail: {
		page: 'layout', label: 'appset.rail_density', about: 'The strip of servers', example: '-icons',
		choices: list([
			{ name: 'full', value: 'full', label: 'appset.rail_full' },
			{ name: 'icons', value: 'icons-only', label: 'appset.rail_icons' },
			{ name: 'hidden', value: 'hidden', label: 'appset.rail_hidden', also: ['off'] }
		])
	},
	// ---- what reaches you
	notifications: {
		page: 'notifications', label: 'notif.desktop_label', about: 'Notifications on this device', example: '-off', also: ['notifs'],
		choices: ON_OFF
	},
	mentions: {
		page: 'notifications', label: 'settings_cmd.mentions', about: 'Which mentions reach you', example: '-only-me',
		choices: list([
			{ name: 'all', value: 'all', label: 'settings_cmd.mentions_all' },
			{ name: 'no-everyone', value: 'no-everyone', label: 'settings_cmd.mentions_no_everyone' },
			{ name: 'no-roles', value: 'no-roles', label: 'settings_cmd.mentions_no_roles' },
			{ name: 'only-me', value: 'only-me', label: 'settings_cmd.mentions_only_me' }
		])
	},
	previews: {
		page: 'notifications', label: 'notif.preview_label', about: 'Message text inside notifications', example: '-off', also: ['preview'],
		choices: ON_OFF
	},
	sound: {
		page: 'notifications', label: 'notif.volume', about: 'How loud notifications are', example: '40',
		choices: list([]), volume: { label: 'notif.volume' }
	},
	ringtone: {
		page: 'notifications', label: 'notif.ringtone_label', about: 'The call ringtone, or how loud it is', example: '-soft-chime',
		choices: list([
			{ name: 'classic-bell', value: 'classic-bell', text: 'Classic bell', also: ['bell'] },
			{ name: 'soft-chime', value: 'soft-chime', text: 'Soft chime', also: ['chime'] },
			{ name: 'pulse', value: 'pulse', text: 'Pulse' }
		]),
		volume: { label: 'notif.ringtone_volume' }
	},
	// ---- calls and uploads
	mic: {
		page: 'audio', label: 'audio_settings.microphone', about: 'Your microphone in a call', example: '-off',
		choices: list([
			{ name: 'on', value: 'on', label: 'audio_settings.on', also: ['unmute', 'unmuted'] },
			{ name: 'off', value: 'off', label: 'audio_settings.off', also: ['mute', 'muted'] }
		])
	},
	noise: {
		page: 'audio', label: 'audio_settings.noise_suppression', about: 'Noise suppression on your microphone', example: '-strong',
		choices: list([
			{ name: 'auto', value: 'auto', label: 'audio_settings.automatic', also: ['automatic', 'on'] },
			{ name: 'light', value: 'dsp', label: 'audio_settings.light' },
			{ name: 'strong', value: 'rnn', label: 'audio_settings.strong_noise' },
			{ name: 'off', value: 'studio', label: 'audio_settings.off' }
		])
	},
	spatial: {
		page: 'audio', label: 'audio_settings.place_voices', about: 'Voices placed around you in a call', example: '-on',
		choices: ON_OFF
	},
	share: {
		page: 'audio', label: 'audio_settings.screen_res', about: 'How sharp your shared screen is', example: '-720p',
		choices: list([
			{ name: 'auto', value: 'auto', label: 'audio_settings.automatic', also: ['automatic'] },
			{ name: '1080p', value: '1080p', text: '1080p', also: ['1080'] },
			{ name: '720p', value: '720p', text: '720p', also: ['720'] },
			{ name: '480p', value: '480p', text: '480p', also: ['480'] },
			{ name: '144p', value: '144p-mobile', text: '144p', also: ['144'] },
			{ name: 'source', value: 'source-unbounded', label: 'audio_settings.source', also: ['full'] }
		])
	},
	compress: {
		page: 'chat', label: 'appset.video_comp', about: 'Make videos smaller before they are sent', example: '-off',
		choices: ON_OFF
	}
} satisfies Record<string, QuickSetting>;

export type QuickVerb = keyof typeof QUICK_SETTINGS;
export const quickSetting = (verb: QuickVerb): QuickSetting => QUICK_SETTINGS[verb];

/** One word that says both the setting and the choice. */
export const QUICK_WORDS: Record<string, { verb: QuickVerb; value: string; about: string }> = {
	mute: { verb: 'mic', value: 'off', about: 'Mute your microphone in a call' },
	unmute: { verb: 'mic', value: 'on', about: 'Unmute your microphone in a call' }
};
