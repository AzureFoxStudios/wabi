<!-- The details of the moving background: which one, its colors and its pace. Shown and saved as it is changed.
     Whether there is one at all is chosen a step earlier (Theme background, AppearanceSettingsTab). -->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import { _ } from '$lib/i18n';
	import { showToast } from '$lib/toast';
	import SettingsRange from '$lib/components/settings/SettingsRange.svelte';
	import ColorField from '$lib/components/ui/ColorField.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import { saveThemeNow, saveThemeSoon } from '$lib/theme/themeRecord';
	import { clearOwnBackground, currentTheme, sceneryChoice, themeStore } from '$lib/theme/themeStore';
	import type { ThemeAmbientOverride } from '../../types/theme';
	import { ambientValues, changeAmbient, chooseAmbient } from './ambientChoice';
	import { effectsRegistry } from './registry';
	import './built-in';
	import { registerImportedEffect } from './importEffect';

	type JokerState = 'title' | 'blind' | 'shop';
	// Speeds are relative to the game's own pace (1 = how the game reads).
	const JOKER: Record<JokerState, { speed: number; intensity: number; size: number }> = {
		title: { speed: 1.15, intensity: 0.7, size: 1 },
		blind: { speed: 1.6, intensity: 1, size: 1.1 },
		shop: { speed: 0.8, intensity: 0.45, size: 0.9 }
	};

	let effects = $state(effectsRegistry.list());
	const saved = $derived($themeStore.themeAmbient);
	const now = $derived(ambientValues($currentTheme));
	const effect = $derived(now.effect);
	/** The colors this background really draws with: a control that changes nothing is not shown. */
	const palette = $derived.by(() => {
		const chosen = effects.find((item) => item.id === effect);
		const uses = chosen?.defaultConfig;
		return [true, Boolean(uses?.color2), Boolean(uses?.color3) && !(chosen?.paintsGround && $currentTheme.look)];
	});
	const everywhere = $derived(Boolean(saved?.globalOverride));
	const joker = $derived((saved?.state?.joker as JokerState | undefined) ?? 'title');

	const times = (value: number) => `${value.toFixed(1)}×`;

	const save = () => saveThemeSoon(() => showToast($_('et.save_failed'), 'error'));

	function change(patch: Partial<ThemeAmbientOverride>) {
		changeAmbient(patch);
		save();
	}

	function putBack() {
		clearOwnBackground();
		save();
	}

	function choose(id: string) {
		chooseAmbient(id);
		save();
	}

	function importEffect() {
		const input = document.createElement('input');
		input.type = 'file';
		input.accept = '.js,.mjs';
		input.onchange = async () => {
			const file = input.files?.[0];
			if (!file) return;
			try {
				const id = await registerImportedEffect(await file.text());
				effects = effectsRegistry.list();
				choose(id);
			} catch (error) {
				console.error('[Effects] Import failed:', error);
				showToast($_('et.invalid'), 'error');
			}
		};
		input.click();
	}

	onDestroy(saveThemeNow);
</script>

<div class="w-srows">
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label">{$_('et.effect')}</p>
			<p class="w-srow__hint">{$_('et.effect_desc')}</p>
		</div>
		<div class="w-srow__control">
			<Select ariaLabel={$_('et.effect')} align="end" options={[{ value: 'none', label: $_('et.none') }, ...effects.map(({ id, name }) => ({ value: id, label: name }))]} value={effect} onchange={choose} />
		</div>
	</div>
	{#if effect !== 'none'}
		{#if effect === 'joker'}
			<div class="w-srow settings-srow--sub">
				<div class="w-srow__text">
					<p class="w-srow__label" id="effect-joker">{$_('et.balatro_state')}</p>
					<p class="w-srow__hint">{$_('et.balatro_desc')}</p>
				</div>
				<div class="w-srow__control">
					<Segmented
						labelledby="effect-joker"
						options={[{ value: 'title', label: $_('reader_doc.title_label') }, { value: 'blind', label: $_('et.state_blind') }, { value: 'shop', label: $_('et.state_shop') }]}
						value={joker}
						onchange={(next) => change({ ...JOKER[next as JokerState], state: { joker: next } })}
					/>
				</div>
			</div>
		{/if}
		<div class="w-srow settings-srow--sub">
			<div class="w-srow__text"><p class="w-srow__label">{$_('et.colors')}</p></div>
			<div class="w-srow__control colors">
				<ColorField label={$_('et.color1')} value={now.color} onchange={(color) => change({ color })} />
				{#if palette[1]}<ColorField label={$_('et.color2')} value={now.color2} onchange={(color2) => change({ color2 })} />{/if}
				{#if palette[2]}<ColorField label={$_('et.color3')} value={now.color3} onchange={(color3) => change({ color3 })} />{/if}
			</div>
		</div>
		<SettingsRange sub id="effect-intensity" label={$_('et.intensity')} text={`${Math.round(now.intensity * 100)}%`} value={now.intensity} min={0} max={1} step={0.05} oninput={(intensity) => change({ intensity })} />
		<SettingsRange sub id="effect-size" label={$_('messages.viewer.details_size')} text={times(now.size)} value={now.size} min={0.5} max={2} step={0.1} oninput={(size) => change({ size })} />
		<SettingsRange sub id="effect-speed" label={$_('mv.speed')} text={times(now.speed)} value={now.speed} min={0.5} max={2} step={0.1} oninput={(speed) => change({ speed })} />
	{/if}
	{#if effect !== 'none' || everywhere}
		<div class="w-srow settings-srow--sub">
			<div class="w-srow__text">
				<p class="w-srow__label" id="effect-everywhere">{$_('et.apply_all')}</p>
				<p class="w-srow__hint">{$_('et.apply_all_desc')}</p>
			</div>
			<div class="w-srow__control"><Switch labelledby="effect-everywhere" checked={everywhere} onchange={(globalOverride) => change({ globalOverride })} /></div>
		</div>
	{/if}
	{#if $sceneryChoice.ownBackground}
		<div class="w-srow">
			<div class="w-srow__text"><p class="w-srow__label">{$_('et.changed')}</p></div>
			<div class="w-srow__control"><button type="button" class="w-btn w-btn--sm" onclick={putBack}>{$_('et.put_back')}</button></div>
		</div>
	{/if}
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label">{$_('et.import_custom')}</p>
			<p class="w-srow__hint">{$_('et.import_desc')}</p>
		</div>
		<div class="w-srow__control"><button type="button" class="w-btn w-btn--sm" onclick={importEffect}>{$_('et.import')}</button></div>
	</div>
</div>

<style>
	.colors {
		flex-wrap: wrap;
	}
</style>
