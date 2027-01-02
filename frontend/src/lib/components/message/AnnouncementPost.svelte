<!--
	A post in an announcement room (design contract §7.19): a large picture, the title, what it opens
	with, and a way to the rest. It is an ordinary message; lib/posts/postParts.ts finds the parts.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { Message, MessageEntity } from '$lib/socket';
	import { parseMessage } from '$lib/markdown';
	import { quotedWords } from '$lib/messageQuote';
	import { coverName, dressCovers, pieceKey } from '$lib/hiddenWords';
	import { activeServerUnspoilAll } from '$lib/serverSettings';
	import { isCovered } from '$lib/spoilers';
	import { pressCover } from './spoilerClick';
	import { currentUser } from '$lib/presenceIdentity';
	import { flowMaps } from '$lib/flow/show';
	import { firstPollSpot, outsidePolls, withoutPoll } from '$lib/polls/block';
	import { pollAside, partWithPoll } from '$lib/polls/alone';
	import PollUnder from '$lib/polls/PollUnder.svelte';
	import { pollCards } from '$lib/polls/show';
	import { outsideFlows } from '$lib/flow/fences';
	import { openPostInReader, type PostPicture } from '$lib/posts/openPost';
	import { countEntries, groupEntries, placePictures, readPost, type PostBlock, type PostEntry } from '$lib/posts/postParts';
	import { holdPhotoSpace, loadWhenNear, withPhotoSize } from './photoSpace';
	import { createLongMessageExcerpt, getLongMessageStats, LONG_MESSAGE_READER_THRESHOLD } from './longMessagePreview';

	let { message, text, picked, pictures, room, canVote, onEnlarge, onPictureMenu, onWordsClick }: {
		message: Message;
		text: string;
		/** The names, rooms and pages that were picked, as they stand in `text`. */
		picked: readonly MessageEntity[];
		pictures: readonly PostPicture[];
		room: { id: string; label: string; kind?: string };
		/** May this person vote in a poll here? */
		canVote: boolean;
		onEnlarge: (url: string, gallery?: string[]) => void;
		onPictureMenu: (event: MouseEvent, message: Message) => void;
		/** Mentions, rooms and links in the words. */
		onWordsClick: (event: MouseEvent) => void;
	} = $props();

	/** Lines without a picture shown here; the Reader has them all. */
	const ROWS = 6;

	const post = $derived(readPost(text));
	const placed = $derived(placePictures(post, pictures));
	const lengthOf = (block: PostBlock) => (block.kind === 'text' ? outsidePolls(outsideFlows(block.text)).length : block.entries.reduce((sum, entry) => sum + entry.text.length, 0));
	const tooLong = $derived(post.lead.reduce((sum, block) => sum + lengthOf(block), 0) > LONG_MESSAGE_READER_THRESHOLD);
	// One poll of a message takes votes, the first of all of it. It stands below the words when none of the parts here holds it.
	const poll = $derived(firstPollSpot(text)?.source ?? '');
	const texts = $derived(post.lead.flatMap((block) => (block.kind === 'text' ? [block.text] : [])));
	const words = $derived(tooLong ? texts.map((part) => createLongMessageExcerpt(poll && firstPollSpot(part)?.source === poll ? withoutPoll(part) : part)).filter(Boolean).slice(0, 1) : texts);
	const votesIn = $derived(tooLong ? -1 : partWithPoll(words, poll));
	const pollBelow = $derived(votesIn < 0 ? pollAside(text).poll : '');
	const pollPlace = $derived({ channelId: room.id, messageId: message.id, clientMessageId: message.clientMessageId ?? '', authorId: message.userId, canVote });
	const opening = $derived(post.lead.flatMap((block) => (block.kind === 'entries' ? block.entries : [])));
	const later = $derived(post.sections.flatMap((section) => section.blocks.flatMap((block) => (block.kind === 'entries' ? block.entries : []))));
	const tiles = $derived([...opening, ...later].filter((entry) => placed.of.has(entry)));
	const plainLines = $derived(opening.filter((entry) => !placed.of.has(entry)));
	const rows = $derived(groupEntries(plainLines.slice(0, ROWS)));
	const more = $derived(post.sections.length > 0 || tooLong || plainLines.length > ROWS);
	const parts = $derived(post.sections.map((section) => ({ title: section.title, count: countEntries(section) })));
	const minutes = $derived(getLongMessageStats(text).readMinutes);

	const reader = $derived($currentUser?.username);
	/** Where each line with a label begins: two of them may say the same. */
	const starts = $derived.by(() => {
		const found = new Map<PostEntry, number>();
		let from = 0;
		for (const block of [post.lead, ...post.sections.map((section) => section.blocks)].flat()) {
			for (const part of block.kind === 'entries' ? block.entries : [block]) {
				const at = text.indexOf(part.text, from);
				if (at < 0) continue;
				if ('label' in part) found.set(part, at);
				from = at + part.text.length;
			}
		}
		return found;
	});
	/** What was picked in the message, for one part of its words: a chip knows its place by counting. */
	function chipsIn(part: string, from = text.indexOf(part)): MessageEntity[] {
		const chips = from < 0 ? [] : picked.filter((chip) => chip.start >= from && chip.end <= from + part.length);
		return chips.map((chip) => ({ ...chip, start: chip.start - from, end: chip.end - from }));
	}
	/** One part of the words. `place` tells its hidden words from those of the other parts. */
	function html(part: string, place: string, from?: number): string {
		const key = coverName(`${message.id}/${place}`, part);
		return dressCovers(parseMessage(part, chipsIn(part, from), { reader }), key,
			(piece) => ($activeServerUnspoilAll ? 'shown' : $isCovered(pieceKey(key, piece), true) ? 'closed' : 'open'), $_('gallery.show_spoiler'));
	}
	const enlarge = (picture: PostPicture) => onEnlarge(picture.url, pictures.length > 1 ? pictures.map((one) => one.url) : undefined);
	const menu = (event: MouseEvent) => { if (pictures.length === 1) onPictureMenu(event, message); };
</script>

{#snippet key(picture: PostPicture, name: 'cover' | 'tile', alt: string)}
	<button type="button" class={name} title={$_('messages.media.click_enlarge')} onclick={() => enlarge(picture)} oncontextmenu={menu}>
		<img src={picture.shown} {alt} loading="lazy" decoding="async" use:loadWhenNear use:holdPhotoSpace={{ url: name === 'cover' ? withPhotoSize(picture.url, picture) : '', box: 'cover' }} />
	</button>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions (clicks come from the links, mentions and hidden words inside, which take keys themselves) -->
<article class="post" onclick={onWordsClick} onkeydown={pressCover}>
	{#if placed.cover}{@render key(placed.cover, 'cover', placed.cover.alt)}{/if}
	{#if post.title}<h3>{quotedWords(post.title)}</h3>{/if}
	{#each words as part, index (index)}{@const drawn = html(part, `w${index}`)}<div class="markdown-content" class:under={index === 0 && post.title} use:flowMaps={{ html: drawn }} use:pollCards={{ ...pollPlace, html: drawn, holds: index === votesIn }}>{@html drawn}</div>{/each}
	{#if pollBelow}<PollUnder source={pollBelow} place={pollPlace} />{/if}
	{#if tiles.length}
		<ul class="tiles">
			{#each tiles as entry, index (entry)}
				{@const picture = placed.of.get(entry)}
				<li>
					{#if picture}{@render key(picture, 'tile', quotedWords(entry.label))}{/if}
					<strong>{quotedWords(entry.label)}</strong>
					<div class="markdown-content">{@html html(entry.text, `t${index}`, starts.get(entry))}</div>
				</li>
			{/each}
		</ul>
	{/if}
	{#if rows.length}
		<dl>
			{#each rows as row, index (index)}
				<div><dt>{quotedWords(row.label)}</dt><dd>{#each row.entries as entry, at (entry)}<div class="markdown-content">{@html html(entry.text, `r${index}.${at}`, starts.get(entry))}</div>{/each}</dd></div>
			{/each}
		</dl>
	{/if}
	{#if placed.rest.length}
		<div class="strip">{#each placed.rest as picture (picture)}{@render key(picture, 'tile', picture.alt)}{/each}</div>
	{/if}
	{#if parts.length}
		<p class="parts">{#each parts as part, index (index)}<span>{quotedWords(part.title)}{#if part.count > 1}{' '}<b>{part.count}</b>{/if}</span>{/each}</p>
	{/if}
	{#if more}
		<button type="button" class="w-btn w-btn--sm" onclick={() => openPostInReader(message, text, room, { pictures })}>
			{$_('announcement_post.read_all', { values: { minutes } })}
		</button>
	{/if}
</article>

<style>
	.post { container: post / inline-size; margin-block: 6px 14px; }
	h3 { margin: 0; color: var(--w-text); font: var(--w-t-title); letter-spacing: 0.005em; text-wrap: balance; overflow-wrap: anywhere; }
	.under { margin-top: 2px; color: var(--w-mute); }
	.post > :global(* + *) { margin-top: 14px; }
	.post > :global(h3 + .under) { margin-top: 4px; }
	.cover, .tile { display: block; padding: 0; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: var(--w-sink); overflow: hidden; cursor: pointer; }
	:is(.cover, .tile):hover { border-color: var(--w-line-strong); }
	:is(.cover, .tile):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.cover { max-width: 100%; }
	/* Never cropped: a tall one is as high as a short screen, not as wide as the column. */
	.cover img { display: block; width: auto; max-width: 100%; height: auto; max-height: 520px; }
	.tile { width: 100%; }
	.tile img { display: block; width: 100%; height: auto; aspect-ratio: 4 / 3; object-fit: cover; object-position: top; }
	.tiles, .strip { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 16px 12px; padding: 0; list-style: none; }
	.tiles strong { display: block; margin-top: 8px; color: var(--w-text); font: var(--w-t-label); }
	.tiles .markdown-content { color: var(--w-mute); font: var(--w-t-small); }
	dl { margin-bottom: 0; border-bottom: var(--w-bw) solid var(--w-line); }
	dl > div { display: grid; grid-template-columns: 7.5rem minmax(0, 1fr); gap: 2px 16px; padding: 8px 0; border-top: var(--w-bw) solid var(--w-line); }
	dt { color: var(--w-text); font: var(--w-t-label); line-height: calc(24px * var(--w-fs)); overflow-wrap: anywhere; }
	dd { margin: 0; }
	dd > div + div { margin-top: 6px; }
	.parts { margin-bottom: 0; display: flex; flex-wrap: wrap; gap: 2px 16px; color: var(--w-mute); font: var(--w-t-small); }
	.parts b { color: var(--w-text); font-weight: 500; font-variant-numeric: tabular-nums; }
	@container post (max-width: 440px) {
		.tiles, .strip { grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); }
		dl > div { grid-template-columns: minmax(0, 1fr); }
	}
</style>
