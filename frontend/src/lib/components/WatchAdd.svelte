<!-- One field, one button: a YouTube link goes in. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { youtubeIdFrom } from '$lib/watchId';

	let { label, primary = false, onadd }: { label: string; primary?: boolean; onadd: (videoId: string) => void } = $props();

	const uid = $props.id();
	let link = $state('');
	let wrong = $state(false);

	function submit(event: SubmitEvent): void {
		event.preventDefault();
		const videoId = youtubeIdFrom(link);
		wrong = !videoId;
		if (!videoId) return;
		link = '';
		onadd(videoId);
	}
</script>

<form class="watch-add" onsubmit={submit}>
	<input
		class="w-field"
		type="text"
		inputmode="url"
		autocomplete="off"
		spellcheck="false"
		bind:value={link}
		oninput={() => (wrong = false)}
		placeholder={$_('watch.paste')}
		aria-label={$_('watch.paste')}
		aria-invalid={wrong || undefined}
		aria-describedby={wrong ? `${uid}-wrong` : undefined}
	/>
	<button type="submit" class={['w-btn', primary && 'w-btn--primary']} disabled={!link.trim()}>{label}</button>
	{#if wrong}<p id="{uid}-wrong" class="watch-add__wrong" role="alert">{$_('watch.bad_link')}</p>{/if}
</form>

<style>
	.watch-add {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		gap: 8px;
		width: 100%;
		margin: 0;
	}
	/* As high as the field. */
	.watch-add > .w-btn {
		height: auto;
	}
	.watch-add__wrong {
		grid-column: 1 / -1;
		margin: 0;
		color: var(--w-danger);
		font: var(--w-t-small);
	}
</style>
