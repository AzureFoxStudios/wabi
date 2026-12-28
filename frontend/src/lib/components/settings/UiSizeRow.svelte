<script lang="ts">
	/** Interface size: everything grows. "Text size" under it changes the words alone. */
	import { _ } from '$lib/i18n';
	import { setUiSize, uiSize, uiSizePlan } from '$lib/uiSize';
	import { UI_SIZES } from '$lib/uiSizePlan';
	import Segmented from '../ui/Segmented.svelte';
	import { textSizeOptions, textSizeValue } from './settingsFrame';

	const options = $derived(textSizeOptions($uiSize, UI_SIZES));
</script>

<div class="w-srow">
	<div class="w-srow__text">
		<p class="w-srow__label" id="interface-size">{$_('ui_size.label')}</p>
		<p class="w-srow__hint">
			{$_('ui_size.hint')}
			{#if $uiSizePlan.heldBack}{$_('ui_size.held_back', { values: { fits: Math.floor($uiSizePlan.zoom * 100) } })}{/if}
		</p>
	</div>
	<div class="w-srow__control">
		<Segmented labelledby="interface-size" {options} value={textSizeValue($uiSize, options)} onchange={(size: number) => setUiSize(size)} />
	</div>
</div>
