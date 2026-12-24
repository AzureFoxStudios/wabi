<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { Message } from '$lib/socket';
	import { openReaderDocument } from '$lib/readerWorkspace';
	import { createLongMessageExcerpt, getLongMessageStats } from './longMessagePreview';

	export let message: Message;
	export let text: string;
	export let contextLabel = '';
	export let spoiler = false;
	/** Kept content (privacy/contentEgress.ts): the Reader renders media from other hosts as links. */
	export let keepOnDevice = false;

	$: excerpt = createLongMessageExcerpt(text);
	$: stats = getLongMessageStats(text);
	$: readerTitle = contextLabel
		? $_('lmp.reader_title_ctx', { values: { user: message.user, context: contextLabel } })
		: $_('lmp.reader_title', { values: { user: message.user } });

	function openInReader(): void {
		openReaderDocument(readerTitle, text, 'markdown', 'chat', undefined, String(message.id), { remoteMedia: !keepOnDevice });
	}
</script>

<article class="long" aria-label={$_('lmp.aria')}>
	<p class="long__facts" aria-label={$_('lmp.length_label')}>
		<span class="w-kicker">{spoiler ? $_('lmp.kicker_spoiler') : $_('lmp.kicker')}</span>
		{$_('lmp.words', { values: { count: stats.wordCount.toLocaleString() } })} · {$_('lmp.read_time', { values: { minutes: stats.readMinutes } })}
	</p>
	{#if spoiler}
		<p class="long__veiled">{$_('lmp.spoiler_copy')}</p>
	{:else}
		<p class="long__start">{excerpt}</p>
	{/if}
	<button type="button" class="w-btn w-btn--sm" title={$_('lmp.hint')} on:click|stopPropagation={openInReader}>{spoiler ? $_('lmp.reveal') : $_('lmp.open')}</button>
</article>

<style>
	/* The message carries on in the Reader: its opening lines on a rule, then the way in. */
	.long {
		display: grid;
		justify-items: start;
		gap: 8px;
		box-sizing: border-box;
		max-width: 46rem;
		margin-top: 4px;
		padding-left: 14px;
		border-left: 2px solid var(--w-line-strong);
	}
	p {
		margin: 0;
	}
	.long__facts {
		color: var(--w-faint);
		font: var(--w-t-mono);
		font-variant-numeric: tabular-nums;
	}
	.long__facts .w-kicker {
		margin-right: 8px;
	}
	.long__start {
		color: var(--w-text);
		font: var(--w-t-chat);
		overflow-wrap: anywhere;
		white-space: pre-wrap;
		mask-image: linear-gradient(to bottom, black 70%, transparent 100%);
	}
	.long__veiled {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
</style>
