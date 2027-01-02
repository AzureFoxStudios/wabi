<script lang="ts">
	/** The round picture of a bot, and the button that picks another one. */
	import { _ } from '$lib/i18n';

	let { shown, name, disabled = false, onpick }: {
		/** Ready to draw: an address with its link, or a picture of this device. */
		shown: string;
		name: string;
		disabled?: boolean;
		onpick: (file: File) => void;
	} = $props();

	let input = $state<HTMLInputElement>();
	function picked(from: HTMLInputElement) {
		const file = from.files?.[0];
		// The same file can be picked again.
		from.value = '';
		if (file) onpick(file);
	}
</script>

<div>
	<span aria-hidden="true">{#if shown}<img src={shown} alt="" />{:else}{name.trim().charAt(0).toUpperCase()}{/if}</span>
	<button type="button" class="w-btn" {disabled} onclick={() => input?.click()}>{$_(shown ? 'bots.other_picture' : 'bots.picture')}</button>
	<input bind:this={input} hidden type="file" accept="image/png,image/jpeg,image/gif,image/webp" aria-label={$_('bots.picture')} onchange={(event) => picked(event.currentTarget)} />
</div>

<style>
	div { display: flex; align-items: center; gap: 10px; }
	span { display: grid; flex: none; width: 40px; height: 40px; place-items: center; overflow: hidden; border-radius: 50%; background: var(--w-raise); color: var(--w-text); font: var(--w-t-label); }
	img { display: block; width: 100%; height: 100%; object-fit: cover; }
	@media (max-width: 640px) { button { min-height: 44px; } }
</style>
