<script lang="ts">
	/** Before, during and instead of a preview: one start key, one line of progress, or what went wrong. */
	import { _ } from '$lib/i18n';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';

	interface Props {
		mode: 'start' | 'busy' | 'error' | 'note';
		title: string;
		detail?: string;
		onstart?: () => void;
		onretry?: () => void;
		retryLabel?: string;
	}
	let { mode, title, detail = '', onstart, onretry, retryLabel = $_('three_mf.retry_import') }: Props = $props();
</script>

<div class="preview-state" role={mode === 'busy' ? 'status' : undefined}>
	{#if mode === 'error'}
		<Notice {title} text={detail} {onretry} {retryLabel} />
	{:else}
		{#if mode === 'start'}<button type="button" class="w-btn" onclick={onstart}>{title}</button>
		{:else}<strong>{title}</strong>{/if}
		{#if detail}<span>{detail}</span>{/if}
		{#if mode === 'busy'}<LoadLine active label={title} />{/if}
	{/if}
</div>

<style>
	.preview-state {
		position: relative;
		display: flex;
		flex: 1;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 10px;
		box-sizing: border-box;
		width: 100%;
		min-height: 180px;
		padding: 20px;
		background: var(--w-sink);
		color: var(--w-text);
		text-align: center;
	}
	.preview-state > :global(.w-notice) {
		max-width: 520px;
		text-align: start;
	}
	strong {
		font: var(--w-t-label);
	}
	.preview-state > span {
		max-width: 52ch;
		color: var(--w-mute);
		font: var(--w-t-caption);
		overflow-wrap: anywhere;
		text-wrap: balance;
	}
</style>
