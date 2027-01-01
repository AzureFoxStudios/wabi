<!-- The room #art: a drawing, an opinion about it, and the cat. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Line from './Line.svelte';
	import cat from './pictures/cat.webp';
	import tower from './pictures/tower.webp';

	let { time }: { time: string } = $props();
</script>

<ul class="window">
	<Line who="sofia" {time} says={$_('opening_story.art_says_1')} marks={[{ emoji: '🔥', count: 4, mine: true }]}>
		<img src={tower} width="1200" height="750" loading="lazy" decoding="async" alt={$_('opening_story.alt_tower')} />
	</Line>
	<Line who="iris" {time} says={$_('opening_story.art_says_2')} to={{ who: 'sofia', says: $_('opening_story.art_says_1') }} />
	<Line who="jun" {time} says={$_('opening_story.art_says_3')} marks={[{ emoji: '❤️', count: 3 }]}>
		<img class="big" src={cat} width="900" height="563" loading="lazy" decoding="async" alt={$_('opening_story.alt_cat')} />
	</Line>
	<Line who="sofia" {time} says={$_('opening_story.art_says_4')} />
</ul>

<style>
	ul {
		padding: 20px 16px 6px;
	}
	img {
		display: block;
		width: min(100%, 250px);
		height: auto;
		margin: 6px 0 4px;
		border-radius: 6px;
		background: var(--w-raise);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.big {
		width: 100%;
	}
	@media (min-width: 760px) {
		ul {
			padding: 24px 24px 10px;
		}
		.big {
			width: min(100%, 400px);
		}
	}
</style>
