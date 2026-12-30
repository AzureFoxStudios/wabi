<script lang="ts">
	import { _ } from '$lib/i18n';
	import { createEventDispatcher } from 'svelte';
	import { isTerminalStatus, sameNetworkOnly, transferSize, type FileTransfer } from '$lib/fileTransfers';
	import { expressionScope } from '$lib/stickers/preferences';
	import Icon from './ui/Icon.svelte';

	export let transfer: FileTransfer;

	const dispatch = createEventDispatcher<{
		cancel: void;
		pause: void;
		resume: void;
		restart: void;
		save: void;
		remove: void;
	}>();

	function formatSpeed(bytesPerSec?: number): string {
		if (bytesPerSec == null || bytesPerSec <= 0) return '';
		return `${transferSize(bytesPerSec)}/s`;
	}

	$: state = {
		pending: $_('transfer.status_pending'),
		preparing: $_('transfer.status_preparing'),
		requesting: $_('transfer.status_requesting'),
		connecting: $_('transfer.status_connecting'),
		transferring: $_('transfer.status_transferring'),
		paused: $_('transfer.status_paused'),
		verifying: $_('transfer.status_verifying'),
		saving: $_('transfer.status_saving'),
		unsaved: $_('transfer.status_unsaved'),
		complete: $_('transfer.status_complete'),
		failed: $_('transfer.status_failed'),
		cancelled: $_('transfer.status_cancelled')
	}[transfer.status];
	$: name = transfer.fileName || $_('messages.file');
	$: person = { values: { name: transfer.person.name } };
	$: note = [
		transfer.note && $_(transfer.note.key, { values: transfer.note.values }),
		transfer.status === 'requesting' && $sameNetworkOnly && $sameNetworkOnly === transfer.source?.scope && $_('transfer.same_network'),
		// What did not arrive can only come from them again, unless there is no way at all.
		transfer.direction === 'receive' && transfer.status === 'failed' && !transfer.kept && transfer.note?.key !== 'transfer.no_way' && $_('transfer.ask_again', person)
	].filter(Boolean).join(' ');
	$: remove = $_('common.remove_named', { values: { name } });

	$: done = Math.min(100, Math.round(transfer.progress * 100));
	/** While it moves, how far it is stands in the place of the state: the lines of a side panel are short. */
	$: running = transfer.status === 'transferring';
	$: ended = isTerminalStatus(transfer.status);
	$: held = ended && Boolean(transfer.kept);
	$: figures = transfer.kept || transfer.status === 'complete' ? transferSize(transfer.fileSize) : `${transferSize(transfer.transferredBytes)} / ${transferSize(transfer.fileSize)}`;
	$: speed = running ? formatSpeed(transfer.speedBytesPerSec) : '';
</script>

<article class="transfer" class:held data-status={transfer.status}>
	<span class="way" title={transfer.direction === 'send' ? $_('transfer.outgoing') : $_('transfer.incoming')}><Icon name={transfer.direction === 'send' ? 'upload' : 'download'} size={16} /></span>
	<strong title={name}>{name}</strong>
	<div class="about">
		<span><b title="{$_('transfer.chunks')} {transfer.completedChunks} / {transfer.totalChunks}">{figures}</b> {transfer.direction === 'send' ? $_('transfer.to', person) : $_('transfer_center.from', person)}</span>
		{#if speed}<span>· <b>{speed}</b></span>{/if}
	</div>
	<span class="state" title={running ? state : undefined}>{running ? `${done}%` : state}</span>
	<div class="acts">
		{#if running}<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => dispatch('pause')} title={$_('transfer.pause_title')} aria-label={$_('transfer.pause_title')}><Icon name="pause" size={16} /></button>{/if}
		{#if transfer.status === 'paused'}<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => dispatch('resume')} title={$_('transfer.resume_title')} aria-label={$_('transfer.resume_title')}><Icon name="play" size={16} /></button>{/if}
		{#if ended && transfer.source?.scope === $expressionScope}<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => dispatch('restart')} title={$_('transfer.retry_title')} aria-label={$_('transfer.retry_title')}><Icon name="refresh" size={16} /></button>{/if}
		{#if held}
			<button type="button" class="w-btn w-btn--sm" class:w-btn--quiet={transfer.status === 'complete'} on:click={() => dispatch('save')}>{$_('common.save')}</button>
			<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => dispatch('remove')} title={remove} aria-label={remove}><Icon name="x" size={16} /></button>
		{/if}
		{#if !ended}<button type="button" class="w-ibtn w-ibtn--sm" on:click={() => dispatch('cancel')} title={$_('transfer.cancel_title')} aria-label={$_('transfer.cancel_title')}><Icon name="x" size={16} /></button>{/if}
	</div>
	{#if note}<p class="note" role={transfer.status === 'failed' ? 'alert' : undefined}>{note}</p>{/if}
	{#if !ended}<div class="line" role="progressbar" aria-label={name} aria-valuemin="0" aria-valuemax="100" aria-valuenow={done}><i style:width="{done}%"></i></div>{/if}
</article>

<style>
	/* The state and the buttons stand beside the name; what is said about the file has a line of its own. */
	.transfer {
		position: relative;
		display: grid;
		grid-template-columns: 16px minmax(0, 1fr) auto auto;
		align-content: center;
		align-items: center;
		gap: 2px 10px;
		min-height: 56px;
		padding: 8px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		color: var(--w-text);
	}
	.way {
		display: grid;
		grid-row: 1 / span 2;
		color: var(--w-faint);
	}
	strong,
	.about span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* Where there is no room for the speed it is not there, instead of half of it. */
	.about {
		display: flex;
		flex-wrap: wrap;
		grid-area: 2 / 2 / auto / -1;
		gap: 0 4px;
		height: calc(16px * var(--w-fs));
		overflow: hidden;
	}
	strong {
		font: var(--w-t-label);
	}
	.about,
	.state,
	.note {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	b {
		margin-right: 4px;
		font: var(--w-t-mono);
	}
	b,
	.state {
		font-variant-numeric: tabular-nums;
	}
	[data-status='failed'] :is(.state, .note) {
		color: var(--w-danger);
	}
	[data-status='complete'] .state {
		color: var(--w-ok);
	}
	[data-status='paused'] .state {
		color: var(--w-warn);
	}
	/* As high as the name, so that a row with buttons is no higher than one without. */
	.acts {
		display: flex;
		align-items: center;
		height: calc(20px * var(--w-fs));
		margin-right: -6px;
	}
	/* A word needs more room than a sign: it stands beside the size, and the name keeps its line. */
	.held .about {
		grid-column: 2;
	}
	.held .acts {
		grid-area: 2 / 3 / auto / -1;
		gap: 6px;
		justify-self: end;
		height: auto;
	}
	.note {
		grid-column: 2 / -1;
		margin: 2px 0 0;
		overflow-wrap: anywhere;
	}
	/* A finger needs more: here the whole button is inside its row. */
	@media (pointer: coarse) {
		.transfer {
			padding-block: 12px;
		}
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
