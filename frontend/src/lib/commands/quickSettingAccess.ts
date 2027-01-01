/**
 * How each quick setting is read and saved: the same stores, keys and follow-up work as its row on
 * the Settings pages. Loaded when a quick command is first used; what calls need comes later still.
 */
import { get } from 'svelte/store';
import { getStoredAccessibilitySettings, updateAccessibilitySettings, type AccessibilitySettings } from '$lib/accessibility';
import { isInCall, isMuted } from '$lib/callingStateStores';
import { _, currentLocale, setAppLocale } from '$lib/i18n';
import { navDock, railDensity, type RailDensity } from '$lib/layoutStoreStates';
import { getStoredAudioProcessingMode, getStoredScreenShareQualityPreset, getStoredSpatialAudioSettings, setAudioProcessingMode, setScreenShareQualityPreset, setSpatialAudioEnabled, type AudioProcessingMode, type ScreenShareQualityPreset } from '$lib/mediaRuntime';
import { getCallRingtoneMode, getCallRingtoneVolume, getNotificationSquelchSettings, getNotificationVolume, isNotificationPreviewEnabled } from '$lib/notificationSettings';
import { notificationsOn, switchNotifications } from '$lib/notificationSwitch';
import { profileOsReducedMotion } from '$lib/profileAppearance';
import { isVideoCompressionEnabled, setVideoCompressionEnabled, whyNoSmallerVideo } from '$lib/video/videoCompressionSettings';
import type { QuickVerb } from './quickSettings';

/** `refused` says why nothing changed; `note` is said in place of the usual words. */
export interface QuickAnswer { refused?: string; note?: string }

export interface QuickAccess {
	read(): string;
	write(value: string): QuickAnswer | undefined | void | Promise<QuickAnswer | undefined | void>;
	/** Why it cannot be used right now, asked before anything else. */
	blocked?(): string | null;
}

const onOff = (on: boolean) => (on ? 'on' : 'off');
const accessibility = <K extends keyof AccessibilitySettings>(key: K): QuickAccess => ({
	read: () => String(getStoredAccessibilitySettings()[key]),
	write: (value) => { updateAccessibilitySettings({ [key]: value } as Partial<AccessibilitySettings>); }
});
const volume = (key: string, read: () => number): QuickAccess => ({
	read: () => String(Math.round(read() * 100)),
	write: (value) => { localStorage.setItem(key, String(Number(value) / 100)); }
});

const ACCESS: Record<QuickVerb, QuickAccess> = {
	density: accessibility('messageDensity'),
	avatars: accessibility('chatAvatarMode'),
	names: accessibility('roleColorMode'),
	align: {
		read: () => onOff(getStoredAccessibilitySettings().ownMessagesOnRight),
		write: (value) => { updateAccessibilitySettings({ ownMessagesOnRight: value === 'on' }); }
	},
	motion: {
		read: () => onOff(getStoredAccessibilitySettings().reducedMotion),
		write: (value) => {
			const { reducedMotion } = updateAccessibilitySettings({ reducedMotion: value === 'on' });
			// The newer surfaces read this mark, which the switch in Settings also sets.
			if (reducedMotion) document.documentElement.setAttribute('data-motion', 'reduce');
			else document.documentElement.removeAttribute('data-motion');
			if (!reducedMotion && get(profileOsReducedMotion)) return { note: get(_)('appset.os_motion').trim() };
		}
	},
	language: {
		read: () => get(currentLocale),
		write: async (value) => {
			await setAppLocale(value);
			// A language that cannot be downloaded leaves English.
			if (get(currentLocale) !== value) return { refused: get(_)('settings_cmd.failed') };
		}
	},
	sidebar: {
		read: () => get(navDock),
		write: async (value) => { (await import('$lib/layoutStore')).layoutStore.setNavDock(value as 'left' | 'right'); }
	},
	rail: {
		read: () => get(railDensity),
		write: async (value) => {
			railDensity.set(value as RailDensity);
			(await import('$lib/railLayout')).persistRailLayout();
		}
	},
	notifications: {
		read: () => onOff(notificationsOn()),
		write: async (value) => {
			const { changed, message } = await switchNotifications(value === 'on');
			return changed ? { note: message } : { refused: message };
		}
	},
	mentions: {
		read: () => {
			const { suppressEveryoneHere, suppressRoleMentions } = getNotificationSquelchSettings();
			return suppressEveryoneHere ? (suppressRoleMentions ? 'only-me' : 'no-everyone') : suppressRoleMentions ? 'no-roles' : 'all';
		},
		write: (value) => {
			localStorage.setItem('suppressEveryoneHereMentions', String(value === 'only-me' || value === 'no-everyone'));
			localStorage.setItem('suppressRoleMentions', String(value === 'only-me' || value === 'no-roles'));
		}
	},
	previews: {
		read: () => onOff(isNotificationPreviewEnabled()),
		write: (value) => {
			localStorage.setItem('notificationPreviewEnabled', String(value === 'on'));
			window.dispatchEvent(new Event('wabi:notification-settings-changed'));
		}
	},
	sound: volume('notificationVolume', getNotificationVolume),
	ringtone: {
		read: getCallRingtoneMode,
		write: (value) => { localStorage.setItem('callRingtoneMode', value); }
	},
	mic: {
		blocked: () => (get(isInCall) ? null : get(_)('settings_cmd.not_in_call')),
		read: () => onOff(!get(isMuted)),
		write: async (value) => {
			(await import('$lib/calling')).toggleMute();
			// A room can keep a microphone off; the call then says why itself.
			if (onOff(!get(isMuted)) !== value) return { refused: '' };
		}
	},
	noise: {
		read: getStoredAudioProcessingMode,
		write: async (value) => {
			setAudioProcessingMode(value as AudioProcessingMode);
			const calling = await import('$lib/calling');
			calling.clearAudioPerformanceFallbackOverride();
			void calling.applyCurrentAudioProcessingToLocalTrack();
		}
	},
	spatial: {
		read: () => onOff(getStoredSpatialAudioSettings().enabled),
		write: async (value) => {
			setSpatialAudioEnabled(value === 'on');
			(await import('$lib/calling')).refreshSpatialAudioRuntime();
		}
	},
	share: {
		read: getStoredScreenShareQualityPreset,
		write: (value) => { setScreenShareQualityPreset(value as ScreenShareQualityPreset); }
	},
	compress: {
		blocked: () => { const why = whyNoSmallerVideo(); return why && get(_)(why); },
		read: () => onOff(isVideoCompressionEnabled()),
		write: (value) => { setVideoCompressionEnabled(value === 'on'); }
	}
};

const RINGTONE_VOLUME = volume('callRingtoneVolume', getCallRingtoneVolume);

export const quickAccess = (verb: QuickVerb, isVolume: boolean): QuickAccess => (isVolume && verb === 'ringtone' ? RINGTONE_VOLUME : ACCESS[verb]);
