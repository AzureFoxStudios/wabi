import { get } from 'svelte/store';
import { _ } from './i18n';
import { getTauriPlatform } from './tauri-platform';

/**
 * What to do when the microphone or the camera was refused in the Android app, null anywhere else.
 * There are no browser settings there, and after a second no Android does not ask again.
 */
export function refusedOnPhone(what: 'microphone' | 'camera'): string | null {
	return getTauriPlatform() === 'android' ? get(_)(`refused_on_phone.${what}`) : null;
}

/** The same for a call. It asks for the camera by itself, and only the error says so (`requestCameraStream`). */
export function callRefusedOnPhone(error: unknown): string | null {
	return refusedOnPhone((error as { device?: 'camera' } | null)?.device ?? 'microphone');
}
