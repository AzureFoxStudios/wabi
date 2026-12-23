<script lang="ts">
	import { _ } from '$lib/i18n';
	import { createEventDispatcher } from 'svelte';
	import type { FileTransfer } from '$lib/p2pFileTransfer';
	import Icon from './ui/Icon.svelte';

	export let transfer: FileTransfer;

	const dispatch = createEventDispatcher<{
		cancel: void;
		pause: void;
		resume: void;
		restart: void;
	}>();

	function formatBytes(bytes: number): string {
		if (bytes === 0) return '0 B';
		const units = ['B', 'KB', 'MB', 'GB', 'TB'];
		const i = Math.floor(Math.log(bytes) / Math.log(1024));
		const val = bytes / Math.pow(1024, i);
		return `${val.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
	}

	function formatSpeed(bytesPerSec?: number): string {
		if (bytesPerSec == null || bytesPerSec <= 0) return '';
		return `${formatBytes(bytesPerSec)}/s`;
	}

	function statusLabel(status: string): string {
		const labels: Record<string, string> = {
			pending: $_('transfer.status_pending'),
			connecting: $_('transfer.status_connecting'),
			preparing: $_('transfer.status_preparing'),
			hashing: $_('transfer.status_hashing'),
			requesting: $_('transfer.status_requesting'),
			transferring: $_('transfer.status_transferring'),
			paused: $_('transfer.status_paused'),
			resuming: $_('transfer.status_resuming'),
			verifying: $_('transfer.status_verifying'),
			complete: $_('transfer.status_complete'),
			failed: $_('transfer.status_failed'),
			cancelled: $_('transfer.status_cancelled')
		};
		return labels[status] || status;
	}

	$: done = Math.min(100, Math.round(transfer.progress * 100));
	$: running = ['transferring', 'connecting', 'requesting', 'resuming'].includes(transfer.status);
	$: ended = ['complete', 'cancelled'].includes(transfer.status);
	$: figures = [
		transfer.status === 'complete' ? formatBytes(transfer.fileSize) : `${formatBytes(transfer.transferredBytes)} / ${formatBytes(transfer.fileSize)}`,
		...(ended ? [] : [`${done}%`]),
		...(running && formatSpeed(transfer.speedBytesPerSec) ? [formatSpeed(transfer.speedBytesPerSec)] : [])
	];
</script>

<article class="transfer" data-status={transfer.status}>
	<span class="way" title={transfer.direction === 'send' ? $_('transfer.outgoing') : $_('transfer.incoming')}><Icon name={transfer.direction === 'send' ? 'upload' : 'download'} size={16} /></span>
	<div class="what">
		<strong title={transfer.fileName}>{transfer.fileName}</strong>
		<span class="figures" title="{$_('transfer.chunks')} {transfer.completedChunks} / {transfer.totalChunks}">{figures.join(' · ')}</span>
	</div>
	<span class="state">{statusLabel(transfer.status)}</span>
	<div class="acts">
		{#if running}<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => dispatch('pause')} title={$_('transfer.pause_title')} aria-label={$_('transfer.pause_title')}><Icon name="pause" size={16} /></button>{/if}
		{#if transfer.status === 'paused'}<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => dispatch('resume')} title={$_('transfer.resume_title')} aria-label={$_('transfer.resume_title')}><Icon name="play" size={16} /></button>{/if}
		{#if transfer.status === 'failed' || transfer.status === 'cancelled'}<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => dispatch('restart')} title={$_('transfer.retry_title')} aria-label={$_('transfer.retry_title')}><Icon name="refresh" size={16} /></button>{/if}
		{#if !ended}<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => dispatch('cancel')} title={$_('transfer.cancel_title')} aria-label={$_('transfer.cancel_title')}><Icon name="x" size={16} /></button>{/if}
	</div>
	{#if transfer.errorMessage}<p class="error" role="alert">{transfer.errorMessage}</p>{/if}
	{#if !ended}<div class="line" role="progressbar" aria-label={transfer.fileName} aria-valuemin="0" aria-valuemax="100" aria-valuenow={done}><i style:width="{done}%"></i></div>{/if}
</article>

<style>
	.transfer {
		position: relative;
		display: grid;
		grid-template-columns: 16px minmax(0, 1fr) auto auto;
		align-items: center;
		gap: 0 10px;
		min-height: 56px;
		padding: 8px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		color: var(--w-text);
	}
	.way {
		display: grid;
		color: var(--w-faint);
	}
	.what {
		display: grid;
		gap: 2px;
		min-width: 0;
	}
	.what > * {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	strong {
		font: var(--w-t-label);
	}
	.figures {
		color: var(--w-mute);
		font: var(--w-t-mono);
		font-variant-numeric: tabular-nums;
	}
	.state {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	[data-status='failed'] .state,
	.error {
		color: var(--w-danger);
	}
	[data-status='complete'] .state {
		color: var(--w-ok);
	}
	[data-status='paused'] .state {
		color: var(--w-warn);
	}
	.acts {
		display: flex;
		margin-right: -6px;
	}
	.error {
		grid-column: 2 / -1;
		margin: 4px 0 0;
		font: var(--w-t-caption);
		overflow-wrap: anywhere;
	}
	/* Progress runs along the row's own hairline. */
	.line {
		position: absolute;
		right: 0;
		bottom: -1px;
		left: 0;
		height: 2px;
	}
	.line i {
		display: block;
		height: 100%;
		background: var(--w-text);
		transition: width var(--w-dur-1) linear;
	}
	[data-status='failed'] .line i {
		background: var(--w-danger);
	}
	[data-status='paused'] .line i {
		background: var(--w-warn);
	}
</style>
