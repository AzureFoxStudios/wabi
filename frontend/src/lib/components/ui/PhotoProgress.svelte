<!--
	How far a `PhotoInSteps` is, over the frame it stands in: a line while the picture itself is on its
	way, and words with Retry when it did not come. The frame around both is positioned.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import LoadLine from './LoadLine.svelte';
	import Notice from './Notice.svelte';

	interface Props { stage: 'coming' | 'here' | 'failed' }
	let { stage = $bindable() }: Props = $props();
</script>

<div class="line"><LoadLine active={stage === 'coming'} delay={400} label={$_('gallery.photo_coming')} /></div>
{#if stage === 'failed'}<div class="fault"><Notice tone="warn" title={$_('gallery.photo_failed')} onretry={() => (stage = 'coming')} retryLabel={$_('common.retry')} /></div>{/if}

<style>
	.line { position: absolute; inset: 0 0 auto; pointer-events: none; }
	/* Between the two arrows, which stand down there on a phone. */
	.fault { position: absolute; inset: auto 72px 12px; display: grid; justify-items: center; }
	/* It lies on a picture of any colour. */
	.fault > :global(.w-notice) { background: var(--w-bg); }
</style>
