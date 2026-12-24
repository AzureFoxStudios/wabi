<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import type { Emoji } from '$lib/socket-types';

	export let suggestions: Emoji[] = [];
	export let selectedIndex = 0;
	export let container: HTMLElement | null = null;
	export let onApply: (index: number) => void | Promise<void>;
</script>

<div class="emoji-suggestions" bind:this={container}>
	{#each suggestions as emoji, index (emoji.id)}
		<button type="button" class="emoji-suggestion" class:selected={index === selectedIndex} on:mousedown|preventDefault={() => void onApply(index)}>
			<img src={shownUrl(emoji.url)} alt="" loading="lazy" decoding="async" />
			<span>:{emoji.name}:</span>
		</button>
	{/each}
</div>

<style>
	/* The frame, rows and hover are in surfaces/composer.css, shared with the @ suggestions. */
	.emoji-suggestion {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		border: 0;
		background: none;
		text-align: start;
		cursor: pointer;
	}
	img {
		flex: none;
		width: 24px;
		height: 24px;
		object-fit: contain;
	}
	span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
