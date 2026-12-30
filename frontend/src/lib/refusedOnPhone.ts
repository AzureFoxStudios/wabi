import { get } from 'svelte/store';
import { _ } from './i18n';
import { getTauriPlatform } from './tauri-platform';

/**
 * What to do when the microphone or the camera was refused in the Android app, null anywhere else.
 * There are no browser settings there, and after a second no Android does not ask again.
 */
export function refusedOnPhone(what: 'microphone' | 'camera' | 'both'): string | null {
	return getTauriPlatform() === 'android' ? get(_)(`refused_on_phone.${what}`) : null;
}
