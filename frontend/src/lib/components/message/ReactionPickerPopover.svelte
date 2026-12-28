<script lang="ts">
	import { modalFocus } from '$lib/actions/modalFocus';
	import { portal } from '$lib/actions/portal';
	import { _ } from '$lib/i18n';
	import { reactionPickerPosition } from './reactionPickerPosition';
	import { pageTop } from '$lib/pageTop';

	export let EmojiPickerComponent: any = null;
	/** The click the picker belongs to, in window coordinates. */
	export let x = 0;
	export let y = 0;
	export let onSelect: (event: CustomEvent<any>) => void;
	export let onClose: () => void;

	let width = 0;
	let height = 0;
	let viewWidth = 0;
	let viewHeight = 0;
	const bar = pageTop();
	$: place = reactionPickerPosition({ x, y: y - bar }, { width, height }, { width: viewWidth, height: viewHeight - bar });
</script>

<svelte:window bind:innerWidth={viewWidth} bind:innerHeight={viewHeight} />

<!-- On the page body, so neither the sidebar nor the header can cover it. -->
<div
	class="reaction-picker-anchor"
	class:unplaced={!width}
	style="left: {place.left}px; top: {place.top + bar}px;"
	role="presentation"
	tabindex="-1"
	bind:offsetWidth={width}
	bind:offsetHeight={height}
	use:portal
	use:modalFocus={onClose}
>
	{#if EmojiPickerComponent}
		<svelte:component this={EmojiPickerComponent} reactionsOnly on:select={onSelect} on:close={onClose} />
	{:else}
		<div class="loading">{$_('emoji_picker.loading')}</div>
	{/if}
</div>

<style>
	.reaction-picker-anchor {
		position: fixed;
		z-index: var(--z-floating-ui, 2250);
		outline: none;
	}

	/* Not display or visibility: either would stop it taking the keyboard focus when it opens. */
	.unplaced {
		opacity: 0;
	}

	.loading {
		padding: 0.75rem 1rem;
		border: 1px solid var(--border-subtle);
		border-radius: 14px;
		background: var(--surface-modal);
		color: var(--text-primary);
	}
</style>
