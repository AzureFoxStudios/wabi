<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { Message } from '$lib/socket';
	import { openPostInReader } from '$lib/posts/openPost';
	import type { KeepReason } from '$lib/privacy/contentEgress';
	import { readPost } from '$lib/posts/postParts';
	import { quotedWords } from '$lib/messageQuote';
	import { veiled } from '$lib/hiddenWords';
	import { pollAside } from '$lib/polls/alone';
	import PollUnder from '$lib/polls/PollUnder.svelte';
	import type { PollPlace } from '$lib/polls/show';
	import { coverOfAll, uncover } from '$lib/spoilers';
	import { createLongMessageExcerpt, getLongMessageStats } from './longMessagePreview';

	export let message: Message;
	export let text: string;
	export let room: { id: string; label: string; kind?: string } = { id: '', label: '' };
	export let spoiler = false;
	/** Kept content (privacy/contentEgress.ts): the Reader renders media from other hosts as links. */
	export let keepReason: KeepReason | null = null;
	/** Where the poll of this message takes votes. */
	export let pollPlace: Omit<PollPlace, 'html'> = {};

	$: title = spoiler ? '' : quotedWords(readPost(aside.rest).title);
	// The title is the first line. The rest is shown as plain words, so the signs for bold go. Hidden
	// words go before anything is cut: a block of them can begin in the title.
	$: aside = pollAside(text);
	$: shown = veiled(aside.rest);
	$: excerpt = createLongMessageExcerpt((title ? shown.trim().replace(/^.*\n?(?:[=-]+[ \t]*\n)?/, '') : shown).replace(/\*\*([^\n]+?)\*\*/g, '$1'));
	$: stats = getLongMessageStats(text);

	function openInReader(): void {
		if (spoiler) uncover(coverOfAll(message));
		openPostInReader(message, text, room, { keepReason });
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
		{#if title}<h3>{title}</h3>{/if}
		<p class="long__start">{excerpt}</p>
		{#if aside.poll}<PollUnder source={aside.poll} place={pollPlace} />{/if}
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
	h3 {
		margin: 0;
		color: var(--w-text);
		font: var(--w-t-subhead);
		overflow-wrap: anywhere;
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
