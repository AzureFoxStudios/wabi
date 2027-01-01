<!--
	What stands below the way in: what is different in Wabi, told as one evening of a made-up group, what
	the box in their hallway means for them, and how somebody gets a place of their own. Everybody here has
	used a chat app: every stop names one difference, and none explains what a room or a call is.
-->
<script lang="ts">
	import { _, dateLocale } from '$lib/i18n';
	import Art from './Art.svelte';
	import Board from './Board.svelte';
	import Gallery from './Gallery.svelte';
	import General from './General.svelte';
	import Hallway from './Hallway.svelte';
	import Handbook from './Handbook.svelte';
	import Loud from './Loud.svelte';
	import { rests } from './motion.svelte';
	import Stop from './Stop.svelte';
	import Street from './Street.svelte';
	import Tomorrow from './Tomorrow.svelte';

	const clock = $derived(new Intl.DateTimeFormat($dateLocale, { hour: 'numeric', minute: '2-digit' }));
	const POINTS = [
		{ title: 'opening_story.different_runs', text: 'opening_story.different_runs_1' },
		{ title: 'opening_story.different_middle', text: 'opening_story.different_middle_1' },
		{ title: 'opening_story.different_paid', text: 'opening_story.different_paid_1' }
	];
	const at = $derived((hour: number, minute: number) => clock.format(new Date(2027, 0, 1, hour, minute)));
</script>

<section class="different">
	<div class="wrap">
		<h2>{$_('opening_story.different_title')}</h2>
		<div class="read">
			{#each POINTS as { title, text } (title)}
				<h3>{$_(title)}</h3>
				<p>{$_(text)}</p>
			{/each}
			<p class="inside">{$_('opening_story.different_inside')}</p>
		</div>
	</div>
</section>

<div class="evening cable">
	<svg class="house" viewBox="1266 346 200 225" aria-hidden="true" {@attach rests}><use href="#op-smoke" /><use href="#op-house-1" /></svg>
	<Stop kind="crew" time={at(20, 52)} icon="hash" room={$_('opening_story.room_general')} lead={$_('opening_story.crew_title')} text={[$_('opening_story.crew_2')]}>
		<General {at} />
	</Stop>
	<Stop kind="art" time={at(21, 24)} icon="hash" room={$_('opening_story.room_art')} lead={$_('opening_story.art_title')} text={[$_('opening_story.art_1'), $_('opening_story.art_2')]}>
		<Art time={at(21, 24)} />
	</Stop>
	<Stop kind="loud" time={at(22, 6)} icon="voice" room={$_('opening_story.room_loud')} lead={$_('opening_story.loud_title')} text={[$_('opening_story.loud_1'), $_('opening_story.loud_2')]}>
		<Loud />
	</Stop>
	<Stop kind="board" time={at(22, 45)} icon="columns" room="Driftwood" lead={$_('opening_story.board_title')} text={[$_('opening_story.board_1'), $_('opening_story.board_2')]}>
		<Board />
	</Stop>
	<Stop kind="book" time={at(23, 30)} icon="book" room={$_('opening_story.room_handbook')} lead={$_('opening_story.book_title')} text={[$_('opening_story.book_1')]}>
		<Handbook {at} />
	</Stop>
	<Stop kind="sketches" time={at(1, 12)} icon="image" room={$_('opening_story.room_sketches')} lead={$_('opening_story.sketch_title')} text={[$_('opening_story.sketch_1'), $_('opening_story.sketch_2')]}>
		<Gallery />
	</Stop>
	<p class="rest">{$_('opening_story.rest_1')} <span>{$_('opening_story.rest_2')}</span></p>
</div>

<Hallway time={at(2, 6)} />
<Street />
<Tomorrow />

<style>
	/* The house of Night Crew stands on its lower edge. */
	.different {
		padding-block: 56px 178px;
		border-bottom: 1px solid var(--w-line-strong);
	}
	.different p {
		max-width: 34em;
		margin-top: 6px;
	}
	.different h3 {
		margin-top: 28px;
		font-size: calc(22px * var(--w-fs));
		line-height: var(--snug);
	}
	.different .inside {
		margin-top: 30px;
		color: var(--w-mute);
	}
	.evening {
		position: relative;
		max-width: 1440px;
		margin: 0 auto;
		padding: 40px var(--pad) 72px;
	}
	.house {
		position: absolute;
		bottom: 100%;
		left: calc(var(--pad) - 20px);
		width: 124px;
		height: auto;
	}
	.rest {
		max-width: 30em;
		margin-top: 68px;
		padding-left: 20px;
		font: 400 calc(22px * var(--w-fs)) / var(--open) var(--w-serif);
		text-wrap: pretty;
	}
	.rest span {
		color: var(--w-mute);
	}
	@media (min-width: 760px) {
		.different {
			padding-block: 72px 218px;
		}
		.evening {
			padding-block: 56px 96px;
		}
		.house {
			left: calc(var(--pad) - 27px);
			width: 164px;
		}
		.rest {
			max-width: none;
			margin-top: 96px;
			padding-left: var(--rail);
			font-size: calc(27px * var(--w-fs));
			line-height: var(--open);
		}
	}
	@media (min-width: 1180px) {
		.different {
			padding-block: 80px 64px;
		}
		.different .wrap {
			display: grid;
			grid-template-columns: minmax(0, 5fr) minmax(0, 6fr);
			column-gap: 88px;
			min-height: 380px;
		}
		.different h3:first-child {
			margin-top: 6px;
		}
		.evening {
			padding-block: 64px 120px;
		}
		.house {
			left: calc(var(--pad) - 33px);
			width: 200px;
		}
		.rest {
			max-width: 1100px;
			margin-top: 128px;
		}
	}
</style>
