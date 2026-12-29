<script lang="ts">
	/** Told while the server is still here. Once it is away, the connection badge says so (ConnectionBadge.svelte). */
	import { _ } from '$lib/i18n';
	import { clockTime, downtime } from '$lib/downtime';
	import { connected } from '$lib/socketConnectionState';
	import Icon from '$lib/components/ui/Icon.svelte';

	let closed = $state<number | null>(null);
	const notice = $derived($connected && $downtime && $downtime.startsAt !== closed ? $downtime : null);
</script>

<!-- Always here, so a screen reader hears the change and not a new region. -->
<div class="downtime" role="status" aria-live="polite">
	{#if notice}
		<div class="w-notice w-notice--warn">
			<Icon name="refresh" />
			<p class="w-notice__title">{$_('downtime.title', { values: { time: clockTime(notice.startsAt) } })}</p>
			<p class="w-notice__text">{$_('downtime.text', { values: { time: clockTime(notice.backBy) } })}</p>
			<div class="w-notice__actions">
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('common.close')} onclick={() => (closed = notice.startsAt)}><Icon name="x" /></button>
			</div>
		</div>
	{/if}
</div>

<style>
	.downtime {
		position: fixed;
		/* Below the bars at the top, two on a computer and one on a phone, so that their buttons stay in reach. */
		top: calc(var(--desktop-titlebar-height, 0px) + 104px + env(safe-area-inset-top, 0px));
		left: 50%;
		z-index: var(--z-lightbox, 2000);
		width: min(440px, calc(100vw - 24px));
		translate: -50% 0;
		pointer-events: none;
	}
	@media (max-width: 767px) {
		.downtime {
			top: calc(60px + env(safe-area-inset-top, 0px));
		}
	}
	.w-notice {
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
		pointer-events: auto;
	}
</style>
