<!-- Driftwood's board. The seagull's card has a ring around it, drawn by hand. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { CREW, type Who } from './crew';
	import Face from './Face.svelte';

	interface Card {
		says: string;
		who: Who;
		when?: string;
		hurry?: 'high' | 'urgent';
		/** Steps done, and how many there are. */
		steps?: [number, number];
		/** Somebody is at it. */
		busy?: boolean;
		ring?: boolean;
	}
	/** In a column that `waits`, a card offers to start with it. */
	const COLUMNS: { name: string; ink: string; count: number; waits?: boolean; cards: Card[] }[] = [
		{ name: 'opening_story.todo', ink: '--w-info', count: 7, waits: true, cards: [
			{ says: 'opening_story.card_fishing', who: 'theo', when: 'opening_story.tomorrow', hurry: 'high' },
			{ says: 'opening_story.card_seagull', who: 'theo', when: 'opening_story.monday', ring: true },
			{ says: 'opening_story.card_playtest', who: 'nora', hurry: 'high' }
		] },
		{ name: 'opening_story.doing', ink: '--w-warn', count: 4, cards: [
			{ says: 'opening_story.card_raft', who: 'jun', when: 'opening_story.today', hurry: 'urgent', steps: [2, 3], busy: true },
			{ says: 'opening_story.card_storm', who: 'amara', steps: [1, 2] },
			{ says: 'opening_story.card_lighthouse', who: 'sofia', hurry: 'high' }
		] },
		{ name: 'opening_story.done', ink: '--w-ok', count: 7, cards: [
			{ says: 'opening_story.card_rowing', who: 'theo' },
			{ says: 'opening_story.card_menu', who: 'leo' },
			{ says: 'opening_story.card_fire', who: 'sofia' }
		] }
	];
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (on a narrow screen it scrolls sideways, also with the keyboard) -->
<div class="board" role="region" tabindex="0" aria-label={$_('opening_story.board_name')}>
	{#each COLUMNS as { name, ink, count, waits, cards } (name)}
		<div class="column" style:--ink="var({ink})">
			<p class="name"><i></i>{$_(name)}<small>{count}</small></p>
			<ul>
				{#each cards as { says, who, when, hurry, steps, busy, ring } (says)}
					<li>
						<p class="says"><i></i>{$_(says)}</p>
						{#if when || hurry || steps}
							<p class="facts">
								{#if when}<span><Icon name="calendar" size={14} />{$_(when)}</span>{/if}
								{#if hurry}<span class={hurry}><i></i>{$_(hurry === 'high' ? 'opening_story.high' : 'opening_story.urgent')}</span>{/if}
								{#if steps}<span><em style:--part={steps[0] / steps[1]}></em>{steps[0]}/{steps[1]}</span>{/if}
							</p>
						{/if}
						<p class="whose"><Face {who} size={20} /><span>{busy ? $_('opening_story.working', { values: { name: CREW[who].name } }) : CREW[who].name}</span>{#if waits && who === 'theo'}<small aria-hidden="true">{$_('opening_story.start_working')}</small>{/if}</p>
						{#if ring}<svg viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><path d="M3.4 15.3C4.2 14 4.8 9.4 8.7 7.2 12.6 5.1 20.2 3.4 26.6 2.5 33 1.6 40.2 1.8 46.9 1.7 53.6 1.5 60 1.2 66.7 1.7 73.3 2.1 81.8 2.7 86.7 4.4 91.7 6.1 94.3 9.3 96.2 11.8 98.1 14.4 97.7 17 97.9 19.7 98.2 22.4 99.4 25.2 97.6 27.9 95.8 30.5 92.5 33.9 87.2 35.6 82 37.3 72.9 37.8 66.1 38.3 59.3 38.8 52.9 38.6 46.1 38.6 39.3 38.6 31.8 39.1 25.3 38.3 18.7 37.5 10.8 35.9 6.8 33.7 2.8 31.6 2.3 28.2 1.3 25.4 0.4 22.7 0.6 20.2 1.1 17.5 1.5 14.7 1 11.5 4 9 7.1 6.5 13.2 3.8 19.4 2.5 25.6 1.2 37.4 1.2 41 0.9" /></svg>{/if}
					</li>
				{/each}
			</ul>
		</div>
	{/each}
</div>

<style>
	.board {
		display: flex;
		gap: 16px;
		overflow-x: auto;
		padding: 0 var(--pad) 14px calc(var(--pad) + 20px);
		scrollbar-width: none;
	}
	.column {
		flex: none;
		width: min(276px, 76vw);
	}
	.name {
		display: flex;
		align-items: center;
		gap: 9px;
		height: 42px;
		border-bottom: 1px solid var(--w-line);
		font: var(--w-t-label);
	}
	.name i {
		width: 13px;
		height: 13px;
		border: 1.5px solid var(--ink);
		border-radius: 50%;
	}
	.name small {
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
	ul {
		display: grid;
		gap: 12px;
		padding-top: 14px;
	}
	li {
		position: relative;
		padding: 13px 14px 0;
		border: 1px solid var(--w-line);
		border-radius: 6px;
		background: var(--w-bg2);
	}
	.says {
		font: 500 15px / 1.4 var(--w-sans);
	}
	.says i,
	.facts i {
		display: inline-block;
		width: 7px;
		height: 7px;
		margin-right: 8px;
		border-radius: 50%;
		background: var(--ink);
		vertical-align: 2px;
	}
	.facts {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 14px;
		margin-top: 7px;
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
	.facts span {
		display: inline-flex;
		align-items: center;
		gap: 7px;
	}
	.facts i {
		margin: 0;
	}
	.high {
		--ink: var(--w-warn);
		color: var(--w-text);
	}
	.urgent {
		--ink: var(--w-danger);
		color: var(--w-text);
	}
	em {
		width: 56px;
		height: 2px;
		background: linear-gradient(90deg, var(--w-warn) calc(var(--part) * 100%), var(--w-line-strong) 0);
	}
	.whose {
		display: flex;
		align-items: center;
		gap: 9px;
		min-height: 44px;
		margin-top: 11px;
		padding: 6px 0;
		border-top: 1px solid var(--w-line);
		color: var(--w-mute);
		font: 400 13px / 1.4 var(--w-sans);
	}
	.whose small {
		margin-left: auto;
		color: var(--w-text);
		font: inherit;
		text-align: end;
	}
	svg {
		position: absolute;
		top: -11px;
		left: -12px;
		width: calc(100% + 24px);
		height: calc(100% + 22px);
		overflow: visible;
		fill: none;
		stroke: var(--w-accent);
		stroke-width: 2.5;
		stroke-linecap: round;
		pointer-events: none;
	}
	li > svg path {
		vector-effect: non-scaling-stroke;
	}
	@media (min-width: 760px) {
		.board {
			gap: 24px;
			padding-left: 14px;
		}
		.column {
			width: 250px;
		}
	}
	@media (min-width: 1180px) {
		.board {
			padding-right: 24px;
		}
	}
</style>
