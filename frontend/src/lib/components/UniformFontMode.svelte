<!-- One font for every name: a settings row, and the font's own rows under it while it is on. -->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import { _ } from '$lib/i18n';
	import { showToast } from '$lib/toast';
	import { saveThemeNow, saveThemeSoon } from '$lib/theme/themeRecord';
	import { themeStore } from '$lib/theme/themeStore';
	import Segmented from './ui/Segmented.svelte';
	import Select from './ui/Select.svelte';
	import Switch from './ui/Switch.svelte';

	const families = ['Arial', 'Georgia', 'Times New Roman', 'Comic Sans MS', 'Courier New', 'Trebuchet MS', 'Verdana', 'Impact', 'Palatino', 'Helvetica'];
	const sizes = [
		{ value: '0.9em', label: $_('upf.size_small') },
		{ value: '1em', label: $_('kan.pri_medium') },
		{ value: '1.2em', label: $_('upf.size_large') },
		{ value: '1.4em', label: $_('uniform_font.size_xl') }
	];
	const weights = [
		{ value: '400', label: $_('upf.normal') },
		{ value: '500', label: $_('kan.pri_medium') },
		{ value: '600', label: $_('uniform_font.weight_semibold') },
		{ value: '700', label: $_('office.editor.bold') }
	];

	const known = <T extends { value: string }>(options: T[], value: string, fallback: string) => (options.some((option) => option.value === value) ? value : fallback);
	const font = $derived({
		enabled: $themeStore.uniformFontEnabled,
		family: families.includes($themeStore.uniformFontFamily) ? $themeStore.uniformFontFamily : 'Georgia',
		size: known(sizes, $themeStore.uniformFontSize, '1em'),
		weight: known(weights, $themeStore.uniformFontWeight, '600'),
		style: $themeStore.uniformFontStyle === 'italic' ? 'italic' : 'normal'
	});

	function change(patch: Partial<typeof font>) {
		themeStore.setUniformFont({ ...font, ...patch });
		saveThemeSoon(() => showToast($_('uniform_font.save_failed'), 'error'));
	}

	onDestroy(saveThemeNow);
</script>

<div class="w-srow">
	<div class="w-srow__text">
		<p class="w-srow__label" id="name-font">{$_('uniform_font.title')}</p>
		<p class="w-srow__hint">{$_('uniform_font.desc')}</p>
	</div>
	<div class="w-srow__control"><Switch labelledby="name-font" checked={font.enabled} onchange={(enabled) => change({ enabled })} /></div>
</div>
{#if font.enabled}
	<div class="w-srow settings-srow--sub">
		<div class="w-srow__text">
			<p class="w-srow__label">{$_('uniform_font.family')}</p>
			<p class="w-srow__hint" style:font-family={font.family} style:font-weight={font.weight} style:font-style={font.style} style:font-size={font.size}>{$_('uniform_font.example_name')}</p>
		</div>
		<div class="w-srow__control">
			<Select ariaLabel={$_('uniform_font.family')} align="end" options={families.map((family) => ({ value: family, label: family }))} value={font.family} onchange={(family) => change({ family })} />
		</div>
	</div>
	<div class="w-srow settings-srow--sub">
		<div class="w-srow__text"><p class="w-srow__label" id="name-font-size">{$_('uniform_font.size')}</p></div>
		<div class="w-srow__control"><Segmented labelledby="name-font-size" options={sizes} value={font.size} onchange={(size) => change({ size })} /></div>
	</div>
	<div class="w-srow settings-srow--sub">
		<div class="w-srow__text"><p class="w-srow__label" id="name-font-weight">{$_('uniform_font.weight')}</p></div>
		<div class="w-srow__control"><Segmented labelledby="name-font-weight" options={weights} value={font.weight} onchange={(weight) => change({ weight })} /></div>
	</div>
	<div class="w-srow settings-srow--sub">
		<div class="w-srow__text"><p class="w-srow__label" id="name-font-italic">{$_('office.editor.italic')}</p></div>
		<div class="w-srow__control"><Switch labelledby="name-font-italic" checked={font.style === 'italic'} onchange={(italic) => change({ style: italic ? 'italic' : 'normal' })} /></div>
	</div>
{/if}
