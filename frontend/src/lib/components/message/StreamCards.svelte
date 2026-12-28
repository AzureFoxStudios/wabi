<!--
	Cards made in this project, at the point of the conversation where they were made. One line says
	who made them; under it lie the cards (CardRow).
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { cardTime, type ProjectCard, type ProjectCardsState } from '$lib/projectCards';
	import CardRow from './CardRow.svelte';
	import { colorOf, namesIn } from './streamPeople';
	import StreamRow from './StreamRow.svelte';

	let { cards, state: live }: { cards: ProjectCard[]; state: ProjectCardsState } = $props();

	const nameOf = $derived($namesIn(live.people));
	const makers = $derived([...new Set(cards.map((card) => card.createdByUserId))]);
</script>

<StreamRow kind="stream-cards" at={cardTime(cards[cards.length - 1])} who={makers} {nameOf} colorOf={$colorOf}
	does={$_(cards.length === 1 ? 'spb.added_one' : 'spb.added_many', { values: { n: cards.length } })}>
	<CardRow {cards} {live} surface="discussion" {nameOf} colorOf={$colorOf} />
</StreamRow>
