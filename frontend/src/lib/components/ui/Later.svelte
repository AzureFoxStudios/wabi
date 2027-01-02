<!--
	A piece of a page that comes on demand (src/lib/laterPart.ts):

	  const calendar = laterPart(() => import('./ProjectCalendar.svelte'), import.meta.url);

	  <Later part={calendar}>{#snippet children(ProjectCalendar)}<ProjectCalendar {channelId} />{/snippet}</Later>

	`waiting` draws something else than the line once it takes longer than a moment, for a dialog for example. It gets
	`again` when the piece was lost for good, for the button that asks anew.
-->
<script lang="ts" generics="C">
	import { onDestroy, untrack, type Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import type { LaterPart } from '$lib/laterPart';
	import LoadLine from './LoadLine.svelte';
	import Notice from './Notice.svelte';

	let { part, children, waiting }: { part: LaterPart<C>; children: Snippet<[C]>; waiting?: Snippet<[again: (() => void) | undefined]> } = $props();

	let here = $state.raw(untrack(() => part.now));
	let lost = $state(false), gone = false;
	/** On a good line it is there before anybody could see that it was missing. */
	let late = $state(false);
	const slow = setTimeout(() => (late = true), 200);
	async function ask(): Promise<void> {
		lost = false;
		try { const came = await part.ask(); if (!gone) here = came; }
		catch (error) { console.warn('[App] A part of this page did not arrive:', error); lost = true; }
	}
	if (!untrack(() => here)) void ask();
	onDestroy(() => { gone = true; clearTimeout(slow); });
</script>

<svelte:window ononline={() => { if (lost) void ask(); }} />
{#if here}{@render children(here)}
{:else if waiting}{#if late || lost}{@render waiting(lost ? () => void ask() : undefined)}{/if}
{:else}<div class="later">
	{#if lost}<Notice title={$_('ppage.load_failed')} onretry={() => void ask()} retryLabel={$_('common.retry')} />
	{:else}<LoadLine label={$_('common.loading')} />{/if}
</div>{/if}

<style>
	.later { min-height: 2px; }
	.later :global(.w-notice) { margin: var(--w-gutter); }
</style>
