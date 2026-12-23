<script lang="ts">
	import { syncProgress } from '$lib/socket';
	import { onDestroy } from 'svelte';

	$: progress = $syncProgress;
	$: barWidth = progress ? (progress.loaded / Math.max(progress.total, 1)) * 100 : 0;

	// Only appear after 300ms — fast loads never show anything
	let visible = false;
	let timer: ReturnType<typeof setTimeout> | null = null;

	$: {
		if (progress && !visible) {
			timer = setTimeout(() => { visible = true; }, 300);
		} else if (!progress) {
			visible = false;
			if (timer) { clearTimeout(timer); timer = null; }
		}
	}

	onDestroy(() => { if (timer) clearTimeout(timer); });
</script>

{#if progress && visible}
	<div class="sync-bar-top">
		<div class="sync-fill" style="width: {barWidth}%"></div>
	</div>
	<div class="sync-label">
		<span class="sync-channel">#{progress.current}</span>
		<span class="sync-count">{progress.loaded}/{progress.total}</span>
	</div>
{/if}

<style>
	/* A line at the very top while messages are fetched, and which channel it is on. */
	.sync-bar-top {
		position: fixed;
		inset: 0 0 auto;
		z-index: var(--z-lightbox, 2000);
		height: 2px;
		background: var(--w-line);
	}
	.sync-fill {
		height: 100%;
		background: var(--w-accent);
		transition: width 0.3s var(--w-ease);
	}
	.sync-label {
		position: fixed;
		top: 8px;
		right: 16px;
		z-index: var(--z-lightbox, 2000);
		display: flex;
		gap: 10px;
		padding: 4px 10px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-sm);
		background: var(--w-bg);
		color: var(--w-text);
		font: var(--w-t-mono);
	}
	.sync-count {
		color: var(--w-mute);
	}
	@media (prefers-reduced-motion: reduce) {
		.sync-fill {
			transition: none;
		}
	}
</style>
