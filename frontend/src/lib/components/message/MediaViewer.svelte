<!--
	The full-window viewer a picture or a video opens in: one bar with what it is and what can be done
	with it, and the thing itself on a quiet ground. It follows the theme, so it is dark on dark
	themes and paper on light ones. Esc, the ground and the last button all close it.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import { modalFocus } from '$lib/actions/modalFocus';
	import { portal } from '$lib/actions/portal';
	import { closeOnBack } from '$lib/actions/closeOnBack';
	import Icon from '../ui/Icon.svelte';

	interface Props {
		name: string;
		/** Dimensions, size, place in the set: counted things, in mono. */
		facts?: string[];
		onclose: () => void;
		actions?: Snippet;
		/** A column beside the thing itself: who made it, what people said about it. */
		aside?: Snippet;
		/** On a phone the thing gets most of the height: it has controls of its own under it. */
		tall?: boolean;
		children: Snippet;
	}
	let { name, facts = [], onclose, actions, aside, tall = false, children }: Props = $props();

	/** Only a press that starts and ends on the ground closes: a drag that ends there does not. */
	let pressedGround = false;
</script>

<div class="viewer" class:viewer--aside={aside} class:viewer--tall={aside && tall} role="dialog" aria-modal="true" aria-label={name} tabindex="-1" use:portal use:modalFocus={onclose} use:closeOnBack={onclose}>
	<header class="viewer__bar" class:viewer__bar--two={actions}>
		<div class="viewer__what">
			<span class="viewer__name" title={name}>{name}</span>
			{#if facts.length}<span class="viewer__facts">{facts.join(' · ')}</span>{/if}
		</div>
		<div class="viewer__acts">
			{@render actions?.()}
			<button type="button" class="w-ibtn" aria-label={$_('messages.viewer.close')} title={$_('messages.viewer.close')} onclick={onclose}><Icon name="x" /></button>
		</div>
	</header>
	<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events (Esc and the close button are the keyboard's way) -->
	<div
		class="viewer__ground"
		onpointerdown={(event) => (pressedGround = event.target === event.currentTarget)}
		onclick={(event) => { if (pressedGround && event.target === event.currentTarget) onclose(); }}
	>
		{@render children()}
	</div>
	{#if aside}<aside class="viewer__aside">{@render aside()}</aside>{/if}
</div>

<style>
	.viewer {
		position: fixed;
		/* Over the page and its dialogs, under the menus it opens. */
		z-index: calc(var(--z-floating-ui, 2250) - 1);
		inset: 0;
		display: grid;
		grid-template-rows: auto minmax(0, 1fr);
		background: var(--w-bg);
		color: var(--w-text);
	}
	:global(:root[data-desktop-shell='true']) .viewer {
		top: var(--desktop-titlebar-height, 0px);
	}
	.viewer__bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px 24px;
		box-sizing: border-box;
		min-height: 56px;
		padding: 0 12px 0 20px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.viewer__what {
		display: flex;
		align-items: baseline;
		gap: 12px;
		min-width: 0;
	}
	.viewer__name {
		overflow: hidden;
		font: var(--w-t-label);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.viewer__facts {
		flex: none;
		color: var(--w-faint);
		font: var(--w-t-mono);
		font-variant-numeric: tabular-nums;
	}
	.viewer__acts {
		display: flex;
		flex: none;
		align-items: center;
		gap: 4px;
	}
	.viewer__ground {
		position: relative;
		display: grid;
		place-items: center;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
		padding: 20px;
		background: var(--w-sink);
	}
	.viewer--aside {
		grid-template-columns: minmax(0, 1fr) 340px;
	}
	.viewer--aside .viewer__bar {
		grid-column: 1 / -1;
	}
	.viewer__aside {
		display: flex;
		flex-direction: column;
		min-height: 0;
		border-inline-start: var(--w-bw) solid var(--w-line);
	}
	/* Narrow windows and phones: the picture on top at full width, the column below it. */
	@media (max-width: 800px) {
		.viewer--aside {
			grid-template-columns: minmax(0, 1fr);
			grid-template-rows: auto minmax(0, 1.2fr) minmax(0, 1fr);
		}
		.viewer--tall {
			grid-template-rows: auto minmax(0, 1.9fr) minmax(0, 1fr);
		}
		.viewer__aside {
			border-block-start: var(--w-bw) solid var(--w-line);
			border-inline-start: 0;
		}
	}
	@media (max-width: 640px) {
		.viewer__bar {
			padding: calc(8px + env(safe-area-inset-top)) 8px 4px 12px;
		}
		/* What can be done with it gets a row of its own. Only the cross does not need one. */
		.viewer__bar--two {
			flex-wrap: wrap;
		}
		.viewer__bar--two .viewer__what {
			flex: 1 1 100%;
		}
		.viewer__bar--two .viewer__acts {
			flex: 1;
			justify-content: flex-end;
		}
		.viewer__ground {
			padding: 8px 8px calc(8px + env(safe-area-inset-bottom));
		}
	}
</style>
