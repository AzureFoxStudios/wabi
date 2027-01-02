<!--
	A card with its long texts, for whoever shows them. The list brings finished cards without (sharedCards.ts,
	`ShortCard`), so they are fetched here, and until then the card says what it has: its title and its first line.
	Once the whole card is there it stays on screen: a newer version only takes its place. So whoever saves it saves the
	card that `children` got, not the one of the list.

	  <WholeCard {card} {onclose}>{#snippet children(card)}…{/snippet}</WholeCard>   in place of a dialog
	  <WholeCard {card} inline>…                                                    inside something else
-->
<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import { wholeCard } from '$lib/business/projectCardApi';
	import { isShort, type ListedCard, type ProjectCard } from '$lib/business/sharedCards';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';

	let { card, inline = false, onclose = () => {}, children }: {
		/** Null for a new card, which needs nothing. */
		card: ListedCard | null; inline?: boolean; onclose?: () => void; children: Snippet<[ProjectCard | null]>;
	} = $props();

	let fetched = $state.raw<ProjectCard | null>(null);
	let failed = $state(false);
	/** On a good line the text is there before anybody could read that it is missing. */
	let late = $state(false);
	const whole: ProjectCard | null = $derived(!card ? null : !isShort(card) ? card : fetched?.taskId === card.taskId ? fetched : null);

	async function read(from: ListedCard, still: () => boolean): Promise<void> {
		failed = false;
		try {
			const now = await wholeCard(from);
			if (still()) fetched = now;
		} catch {
			if (!still()) return;
			failed = true;
			// An older version stands there: nobody has to ask for the newer one.
			if (whole) retry = setTimeout(() => again(from), 5000);
		}
	}
	let asked = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	const again = (from: ListedCard) => { const mine = ++asked; void read(from, () => mine === asked); };
	$effect(() => {
		const now = card;
		if (!now) return;
		if (!isShort(now)) { fetched = now; return; }
		late = false;
		const slow = setTimeout(() => (late = true), 200);
		// Whoever goes through a list with the arrow keys passes many.
		const start = setTimeout(() => again(now), untrack(() => inline) ? 120 : 0);
		return () => { asked++; clearTimeout(slow); clearTimeout(start); clearTimeout(retry); };
	});
</script>

{#snippet waiting(short: ListedCard)}
	{#if isShort(short) && short.short.start}<p class="start">{short.short.start}</p>{/if}
	{#if failed}<Notice title={$_('project_calendar.open_failed')} onretry={() => again(short)} retryLabel={$_('common.retry')} />
	{:else}<LoadLine label={$_('common.loading')} />{/if}
{/snippet}

{#if !card || whole}
	{#if inline && failed && card && whole && whole.revision !== card.revision}<Notice title={$_('project_calendar.open_failed')} onretry={() => again(card)} retryLabel={$_('common.retry')} />{/if}
	{@render children(whole)}
{:else if inline}
	{@render waiting(card)}
{:else if late || failed}
	<BaseModal isOpen onClose={onclose} size="lg" padded title={$_('spb.edit_card')} panelClass="project-card-dialog">
		<h3>{card.title}</h3>
		{@render waiting(card)}
	</BaseModal>
{/if}

<style>
	h3 { margin: 0 0 12px; font: var(--w-t-title); overflow-wrap: anywhere; }
	.start { margin: 0 0 12px; color: var(--w-mute); overflow-wrap: anywhere; }
</style>
