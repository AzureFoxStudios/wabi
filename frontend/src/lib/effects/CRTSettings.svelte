<!-- The old monitor: one slider that bends the whole window. Shown and saved as it is moved. -->
<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { showToast } from '$lib/toast';
	import { getAuthToken } from '$lib/authSession';
	import { BENDS_HERE, TUBE_OFF, clampStrength, tubeLevel } from './crtTube';
	import SettingsRange from '$lib/components/settings/SettingsRange.svelte';
	import { saveThemeNow, saveThemeSoon } from '$lib/theme/themeRecord';
	import { setAmbientState, themeStore } from '$lib/theme/themeStore';

	const LOCAL_KEY = 'wabi-crt-distortion';

	const distortion = $derived(clampStrength($themeStore.themeAmbient?.state?.crtDistortion ?? 0));
	const on = $derived(distortion > TUBE_OFF);
	const word = $derived(
		$_(!on ? 'crt.off' : distortion < 0.18 ? 'crt.light' : distortion < 0.42 ? 'crt.arcade' : distortion < 0.68 ? 'crt.warped' : distortion < 0.86 ? 'crt.bad_sync' : 'crt.dying')
	);

	function change(next: number) {
		setAmbientState({ crtDistortion: clampStrength(next) });
		if (!getAuthToken()) {
			try {
				localStorage.setItem(LOCAL_KEY, String(clampStrength(next)));
			} catch {
				// Kept for this visit only.
			}
		}
		saveThemeSoon(() => showToast($_('crt.toast_failed'), 'error'));
	}

	onMount(() => {
		if (getAuthToken() || typeof $themeStore.themeAmbient?.state?.crtDistortion === 'number') return;
		const local = clampStrength(localStorage.getItem(LOCAL_KEY));
		if (local) change(local);
	});
	onDestroy(saveThemeNow);
</script>

<div class="w-srows">
	<SettingsRange id="crt-distortion" label={$_('crt.heading')} text={!on ? word : `${Math.round(distortion * 100)}% · ${word}`} hint={$_(on && (!BENDS_HERE || $tubeLevel === 0) ? 'crt.note_flat' : 'crt.note')} value={distortion} min={0} max={1} step={0.01} oninput={change} />
</div>
