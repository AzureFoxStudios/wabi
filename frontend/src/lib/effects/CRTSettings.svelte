<!-- The old-monitor effect: one slider that bends the whole window. Shown and saved as it is moved. -->
<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { showToast } from '$lib/toast';
	import { getAuthToken } from '$lib/authSession';
	import SettingsRange from '$lib/components/settings/SettingsRange.svelte';
	import { saveThemeNow, saveThemeSoon } from '$lib/theme/themeRecord';
	import { currentTheme, themeStore } from '$lib/theme/themeStore';

	const LOCAL_KEY = 'wabi-crt-distortion';
	const clamp = (value: number) => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));

	const distortion = $derived(clamp(Number($themeStore.themeAmbient?.state?.crtDistortion ?? 0)));
	const word = $derived(
		$_(distortion <= 0.002 ? 'crt.off' : distortion < 0.18 ? 'crt.light' : distortion < 0.42 ? 'crt.arcade' : distortion < 0.68 ? 'crt.warped' : distortion < 0.86 ? 'crt.bad_sync' : 'crt.dying')
	);

	function change(next: number) {
		// The slider's value lives beside the moving background; the background on screen stays as it is.
		const { themeAmbient } = $themeStore;
		const own = $currentTheme.ambient;
		themeStore.setThemeAmbient({
			...(themeAmbient ?? {
				effect: own?.effect ?? 'none',
				color: own?.color,
				color2: own?.color2,
				color3: own?.color3,
				intensity: own?.intensity ?? 0,
				size: own?.size ?? 1,
				speed: own?.speed ?? 1,
				themeId: $currentTheme.id
			}),
			state: { ...(themeAmbient?.state ?? {}), crtDistortion: clamp(next) }
		});
		if (!getAuthToken()) {
			try {
				localStorage.setItem(LOCAL_KEY, String(clamp(next)));
			} catch {
				// Kept for this visit only.
			}
		}
		saveThemeSoon(() => showToast($_('crt.toast_failed'), 'error'));
	}

	onMount(() => {
		if (getAuthToken() || typeof $themeStore.themeAmbient?.state?.crtDistortion === 'number') return;
		const local = clamp(Number(localStorage.getItem(LOCAL_KEY)));
		if (local) change(local);
	});
	onDestroy(saveThemeNow);
</script>

<div class="w-srows">
	<SettingsRange id="crt-distortion" label={$_('crt.distortion')} text={distortion <= 0.002 ? word : `${Math.round(distortion * 100)}% · ${word}`} hint={$_('crt.note')} value={distortion} min={0} max={1} step={0.01} oninput={change} />
</div>
