<!--
	Settings › Appearance › Effects: which upload animation this device uses. One quiet row. The preview
	opens on request, or when another animation is chosen, and is fetched then.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '../components/ui/Icon.svelte';
	import Select from '../components/ui/Select.svelte';
	import { chooseArrival, uploadArrival } from './choice';
	import { ARRIVAL_KINDS, arrivalKind, type ArrivalKind } from './kinds';

	const WORDS: Record<ArrivalKind, [name: string, hint: string]> = {
		flood: ['upload_arrival.flood', 'upload_arrival.flood_hint'],
		dots: ['upload_arrival.dots', 'upload_arrival.dots_hint'],
		ink: ['upload_arrival.ink', 'upload_arrival.ink_hint'],
		darkroom: ['upload_arrival.darkroom', 'upload_arrival.darkroom_hint'],
		mosaic: ['upload_arrival.mosaic', 'upload_arrival.mosaic_hint'],
		plain: ['upload_arrival.plain', 'upload_arrival.plain_hint']
	};
	const kind = $derived($uploadArrival);
	let showing = $state(false);

	function choose(value: string): void {
		chooseArrival(arrivalKind(value));
		showing = true;
	}
</script>

<div class="w-srows">
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label">{$_('upload_arrival.title')}</p>
			<p class="w-srow__hint">{$_('upload_arrival.hint')}</p>
		</div>
		<div class="w-srow__control">
			<Select id="upload-arrival" ariaLabel={$_('upload_arrival.title')} align="end" options={ARRIVAL_KINDS.map((one) => ({ value: one, label: $_(WORDS[one][0]) }))} value={kind} onchange={choose} />
		</div>
	</div>
	{#if kind !== 'plain'}
		<button type="button" class="w-disclosure" aria-expanded={showing} aria-controls={showing ? 'upload-arrival-preview' : undefined} onclick={() => (showing = !showing)}>
			<Icon name="chevRight" size={16} />
			{$_('upload_arrival.preview')}
		</button>
		{#if showing}
			<div class="w-disclosure__body settings-disclosure__body" id="upload-arrival-preview">
				{#await import('./ArrivalPreview.svelte') then { default: ArrivalPreview }}
					<ArrivalPreview {kind} hint={$_(WORDS[kind][1])} />
				{:catch}
					<p class="w-srow__hint">{$_(WORDS[kind][1])}</p>
				{/await}
			</div>
		{/if}
	{/if}
</div>
