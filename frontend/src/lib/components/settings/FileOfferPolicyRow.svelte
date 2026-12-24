<!--
	Settings › Privacy & security: who may offer me a file directly. The server keeps and
	enforces the choice (lib/privacy/fileOfferPolicy.ts); while it cannot be read no option is
	shown as chosen and none can be picked. Guests have no such setting and see nothing.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { FILE_OFFER_CHOICES } from '$lib/privacy/fileOfferChoice';
	import { fileOfferPolicy, fileOfferScope } from '$lib/privacy/fileOfferPolicy';

	const options = $derived(FILE_OFFER_CHOICES.map((value) => ({ value, label: $_(`file_offers.${value}`) })));
	const known = $derived($fileOfferPolicy.value !== null);
</script>

{#if $fileOfferScope}
	<section class="settings-block" aria-labelledby="privacy-file-offers">
		<h3 class="settings-block__title" id="privacy-file-offers">{$_('file_offers.title')}</h3>
		<div class="w-srows">
			<div class="w-srow file-offers">
				<div class="w-srow__text">
					<p class="w-srow__label" id="privacy-file-offers-label">{$_('file_offers.label')}</p>
					<p class="w-srow__hint">{$_('file_offers.hint')}</p>
				</div>
				<div class="w-srow__control">
					<Segmented
						{options}
						labelledby="privacy-file-offers-label"
						value={$fileOfferPolicy.value ?? undefined}
						disabled={!known || $fileOfferPolicy.state === 'saving'}
						onchange={(choice) => void fileOfferPolicy.save(choice)}
					/>
				</div>
			</div>
		</div>
		{#if $fileOfferPolicy.state === 'unavailable'}
			<p class="settings-inline-status error" role="alert">
				{$_('file_offers.load_error')}
				<button type="button" class="w-btn w-btn--sm" onclick={() => void fileOfferPolicy.reload()}>{$_('file_offers.retry')}</button>
			</p>
		{:else if $fileOfferPolicy.saveFailed}
			<p class="settings-inline-status error" role="alert">{$_('file_offers.save_error')}</p>
		{/if}
	</section>
{/if}

<style>
	/* Three words beside the text only while there is room for both. */
	.file-offers { flex-wrap: wrap; }
</style>
