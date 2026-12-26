<!--
	Cards made in this project, at the point of the conversation where they were made: who made them,
	then the cards themselves. A card is drawn from the board's own record, so it moves on with the
	work: its column changes, and whoever takes it is stamped on it.
	Not a message: no reactions, no reply, no unread count. Pressing a card opens it on the board.
-->
<script lang="ts">
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import { _, currentLocale } from '$lib/i18n';
	import { navigateToRef } from '$lib/navigateToRef';
	import { cardRuns, cardTime, workerOf, type ProjectCard, type ProjectCardsState } from '$lib/projectCards';
	import { serverMembers, users, type User } from '$lib/socket';
	import { inkFor } from '$lib/theme/identity';
	import Icon from '../ui/Icon.svelte';
	import { localDayKey } from './streamMarks';

	let { cards, state: live }: { cards: ProjectCard[]; state: ProjectCardsState } = $props();

	/** A project that made its cards before anybody talked must not bury the conversation. */
	const LIMIT = 6;
	let all = $state(false);
	const hidden = $derived(all ? 0 : Math.max(0, cards.length - LIMIT));
	const runs = $derived(cardRuns(hidden ? cards.slice(hidden) : cards));

	const people = $derived(new Map(live.people.map((person) => [person.id, person])));
	function nameOf(id: number): string {
		const person = people.get(id);
		return person ? `${person.name}${person.isBot ? $_('spb.bot_suffix') : ''}` : $_('project_schedule.member_id', { values: { id } });
	}
	function colorOf(id: number): string | null {
		const same = (user: User) => Number(user.dbUserId) === id;
		return ($serverMembers as User[]).find(same)?.color ?? ($users as User[]).find(same)?.color ?? null;
	}
	const COLUMN: Record<string, string> = {
		ideas: 'insights.status_ideas', todo: 'project_schedule.to_do',
		in_progress: 'project_detail.figure_in_progress', done: 'login.wizard.step_done'
	};
	function when(card: ProjectCard): string {
		const at = cardTime(card);
		const today = localDayKey(at) === localDayKey(Date.now());
		return new Intl.DateTimeFormat($currentLocale || undefined, {
			hour: 'numeric', minute: '2-digit', ...(today ? {} : { day: 'numeric', month: 'short' })
		}).format(at);
	}
	/** Cards that land together come down one after the other. */
	const landing = $derived(cards.filter((card) => live.landed.has(card.taskId)).map((card) => card.taskId));
	const delay = (id: string) => `${Math.min(Math.max(0, landing.indexOf(id)), 5) * 80}ms`;
	const open = (card: ProjectCard) => void navigateToRef({ kind: 'project_card', channelId: card.channelId, taskId: card.taskId });
</script>

<div class="stream-cards" class:still={$accessibilityReducedMotion}>
	{#if hidden}
		<button type="button" class="w-btn w-btn--quiet w-btn--sm earlier" onclick={() => (all = true)}>{$_(hidden === 1 ? 'spb.earlier_card' : 'spb.earlier_cards', { values: { n: hidden } })}</button>
	{/if}
	{#each runs as run (run[0].taskId)}
		{@const maker = run[0].createdByUserId}
		<section class="run" aria-label={$_(run.length === 1 ? 'spb.name_added_one' : 'spb.name_added_many', { values: { name: nameOf(maker), n: run.length } })}>
			<p class="head">
				<Icon name="layers" size={14} />
				<strong style={$inkFor(colorOf(maker))}>{nameOf(maker)}</strong>
				<span>{$_(run.length === 1 ? 'spb.added_one' : 'spb.added_many', { values: { n: run.length } })}</span>
				<time datetime={new Date(cardTime(run[0])).toISOString()}>{when(run[0])}</time>
			</p>
			<ul>
				{#each run as card (card.taskId)}
					{@const worker = workerOf(card)}
					<li class:landing={live.landed.has(card.taskId)} style:--delay={delay(card.taskId)}>
						<button type="button" class="card" data-status={card.status} onclick={() => open(card)}>
							<span class="title">{card.title}</span>
							<span class="lane"><span class="dot"></span>{$_(COLUMN[card.status] ?? COLUMN.todo)}</span>
							{#if worker}
								{#key worker}
									<span class="stamp" class:pressed={live.stamped.has(card.taskId)} style={$inkFor(colorOf(worker))}>
										<span class="disc" aria-hidden="true">{(nameOf(worker).trim().charAt(0) || '?').toUpperCase()}</span>
										<span class="who">{$_('spb.is_working', { values: { name: nameOf(worker) } })}</span>
									</span>
								{/key}
							{/if}
						</button>
					</li>
				{/each}
			</ul>
		</section>
	{/each}
</div>

<style>
	.stream-cards {
		box-sizing:border-box; flex:none; max-width:var(--stream-page); margin:18px 0 0; padding-left:var(--stream-text-x);
		display:flex; flex-direction:column; align-items:stretch; gap:14px;
	}
	.earlier { align-self:flex-start; margin-left:-10px; }
	.run { min-width:0; }
	.head { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 6px; margin:0 0 8px; font:var(--w-t-ui); color:var(--w-mute); }
	.head :global(svg) { align-self:center; color:var(--w-accent); }
	.head strong { font-weight:600; color:var(--ink, var(--w-text)); overflow-wrap:anywhere; }
	.head time { font:var(--w-t-micro); font-variant-numeric:tabular-nums; color:var(--w-faint); }
	ul { display:grid; grid-template-columns:repeat(auto-fill, minmax(min(100%, 200px), 1fr)); gap:8px; margin:0; padding:0; list-style:none; }
	li { min-width:0; display:flex; }
	.card {
		box-sizing:border-box; flex:1; min-width:0; min-height:64px; margin:0; padding:10px 12px;
		display:flex; flex-direction:column; align-items:flex-start; gap:6px; text-align:start; cursor:pointer;
		border:var(--w-bw) solid var(--w-line-strong); border-radius:var(--radius-md); background:var(--w-raise);
		box-shadow:var(--w-shadow-1); color:var(--w-text);
	}
	.card:hover { border-color:var(--w-accent); }
	.card:focus-visible { outline:2px solid var(--w-accent); outline-offset:2px; }
	.title {
		display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:3; line-clamp:3; overflow:hidden;
		font:var(--w-t-label); overflow-wrap:anywhere;
	}
	.lane { font:var(--w-t-caption); color:var(--w-mute); }
	.dot { display:inline-block; width:7px; height:7px; margin-inline-end:5px; border-radius:var(--w-avr); background:var(--w-faint); vertical-align:middle; }
	[data-status='todo'] .dot { background:var(--w-info); }
	[data-status='in_progress'] .dot { background:var(--w-warn); }
	[data-status='done'] .dot { background:var(--w-ok); }
	/* Pressed on by hand: the ink of whoever took the card, a little off straight. */
	.stamp {
		box-sizing:border-box; max-width:100%; margin-top:auto; padding:3px 8px 3px 3px; display:inline-flex; align-items:center; gap:6px;
		border:1.5px solid var(--ink, var(--w-line-strong)); border-radius:var(--radius-md); color:var(--ink, var(--w-text));
		font:var(--w-t-caption); font-weight:600; transform:rotate(-1.5deg);
	}
	.disc {
		flex:none; display:grid; place-items:center; width:20px; height:20px; border-radius:var(--w-avr);
		background:var(--disc, var(--w-lift)); color:var(--on, var(--w-text)); font:600 calc(11px * var(--w-fs)) / 1 var(--w-serif);
	}
	.who { min-width:0; overflow-wrap:anywhere; }

	@media (prefers-reduced-motion: no-preference) {
		.stream-cards:not(.still) .landing { animation:card-land 260ms var(--delay) backwards; }
		.stream-cards:not(.still) .pressed { animation:stamp-press 240ms backwards; }
	}
	@keyframes card-land {
		0% { transform:translateY(-40px) rotate(-2deg); opacity:0; animation-timing-function:cubic-bezier(.48,0,.9,.62); }
		18% { opacity:1; }
		64% { transform:translateY(0) scale(1.025,.96); animation-timing-function:ease-out; }
		79% { transform:translateY(-3px); animation-timing-function:ease-in; }
		100% { transform:none; }
	}
	@keyframes stamp-press {
		0% { transform:rotate(6deg) scale(1.7); opacity:0; animation-timing-function:cubic-bezier(.5,0,.9,.6); }
		65% { transform:rotate(-1.5deg) scale(.94); opacity:1; }
		100% { transform:rotate(-1.5deg); }
	}
</style>
