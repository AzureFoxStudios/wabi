/** Not in callShell.ts: the sign-in page loads that one, and these words come with the app behind it. */
import type { DockMenuEntry } from './callShell';

/**
 * Record, wherever it stands: with pictures or sound only, or Stop while it runs. A device or a person
 * that can't record still gets the rows, with the reason under them.
 */
export function recordMenuItems(
	t: (key: string) => string,
	state: { status: 'idle' | 'recording' | 'saving'; starting: boolean; why: string | null; whyNoPictures: string | null },
	record: (mode?: 'video' | 'audio') => void
): DockMenuEntry[] {
	if (state.status === 'saving') return [{ id: 'record', label: t('recording.saving'), icon: 'record', disabled: true }];
	if (state.status === 'recording' || state.starting) return [{ id: 'record', label: t('recording.stop'), icon: 'record', role: 'menuitemcheckbox', checked: true, onSelect: () => record() }];
	const noPictures = state.why ?? state.whyNoPictures;
	return [
		{ id: 'record', label: t('recording.with_pictures'), icon: 'record', disabled: noPictures !== null, hint: noPictures ?? t('recording.with_pictures_hint'), onSelect: () => record('video') },
		{ id: 'record-sound', label: t('recording.sound_only'), icon: 'voice', disabled: state.why !== null, hint: state.why ? undefined : t('recording.sound_only_hint'), onSelect: () => record('audio') }
	];
}
