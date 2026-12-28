<!--
	Cards made in this project, at the point of the conversation where they were made. One line says
	who made them; under it lie the cards (CardRow).
	Not a message: no reactions, no reply, no unread count.
-->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { cardTime, type ProjectCard, type ProjectCardsState } from '$lib/projectCards';
	import { serverMembers, users, type User } from '$lib/socket';
	import { inkFor } from '$lib/theme/identity';
	import CardRow from './CardRow.svelte';
	import { localDayKey } from './streamMarks';

	let { cards, state: live }: { cards: ProjectCard[]; state: ProjectCardsState } = $props();

	const last = $derived(cards[cards.length - 1]);
	const people = $derived(new Map(live.people.map((person) => [person.id, person])));
	function nameOf(id: number): string {
		const person = people.get(id);
		return person ? `${person.name}${person.isBot ? $_('spb.bot_suffix') : ''}` : $_('project_schedule.member_id', { values: { id } });
	}
	function colorOf(id: number): string | null {
		const same = (user: User) => Number(user.dbUserId) === id;
		return ($serverMembers as User[]).find(same)?.color ?? ($users as User[]).find(same)?.color ?? null;
	}
	const makers = $derived([...new Set(cards.map((card) => card.createdByUserId))]);
	function when(card: ProjectCard): string {
		const at = cardTime(card);
		const today = localDayKey(at) === localDayKey(Date.now());
		return new Intl.DateTimeFormat($currentLocale || undefined, {
			hour: 'numeric', minute: '2-digit', ...(today ? {} : { day: 'numeric', month: 'short' })
		}).format(at);
	}
</script>

<section class="stream-cards" aria-label={$_(cards.length === 1 ? 'spb.name_added_one' : 'spb.name_added_many', { values: { name: makers.map(nameOf).join(', '), n: cards.length } })}>
	<p class="head">
		<time datetime={new Date(cardTime(last)).toISOString()}>{when(last)}</time>
		<span>{#each makers as maker, index (maker)}{index ? ', ' : ''}<strong style={$inkFor(colorOf(maker))}>{nameOf(maker)}</strong>{/each}
		{$_(cards.length === 1 ? 'spb.added_one' : 'spb.added_many', { values: { n: cards.length } })}</span>
	</p>
	<CardRow {cards} {live} surface="discussion" {nameOf} {colorOf} />
</section>

<style>
	.stream-cards { position:relative; box-sizing:border-box; flex:none; max-width:var(--stream-page); margin:18px 0 0; padding-left:var(--stream-text-x); }
	.head { margin:0; font:var(--w-t-ui); color:var(--w-mute); overflow-wrap:anywhere; }
	.head strong { font-weight:600; color:var(--ink, var(--w-text)); }
	/* In the messages' own time column. */
	.head time {
		position:absolute; left:0; width:var(--stream-time); text-align:end; white-space:nowrap;
		font:var(--w-t-micro); line-height:inherit; font-variant-numeric:tabular-nums; color:var(--w-faint);
	}
	@container stream (max-width: 559.98px) {
		.stream-cards { max-width:none; }
		.head time { position:static; margin-inline-end:4px; }
	}
</style>
