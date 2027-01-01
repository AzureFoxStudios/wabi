<!-- The gallery "sketches". In the tower one window goes dark once somebody looks, like somebody forgot it. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { clockwork, CREW, watchSight } from './crew';
	import Face from './Face.svelte';
	import { motion } from './motion.svelte';
	import cat from './pictures/cat.webp';
	import lanterns from './pictures/lanterns.webp';
	import lightOut from './pictures/light-out.webp';
	import spring from './pictures/spring.webp';
	import tower from './pictures/tower.webp';

	let first: HTMLElement;
	let seen = $state(false);
	let out = $state(false);
	const switched = clockwork([[1500, () => (out = true)]], false);

	onMount(() => watchSight(first, 0.7, (now) => (seen = now)));
	$effect(() => {
		if (seen && motion.runs) switched.go();
		return switched.stop;
	});
</script>

<div class="window">
	<p class="whose"><Face who="sofia" size={24} /><b>{CREW.sofia.name}</b><small>{$_('opening_story.works', { values: { count: 4 } })}</small></p>
	<ul>
		<li class="first" class:out={out || !motion.runs} bind:this={first}>
			<img src={tower} width="1200" height="750" loading="lazy" decoding="async" alt={$_('opening_story.alt_tower')} />
			<img class="dark" src={lightOut} width="78" height="78" loading="lazy" decoding="async" alt="" />
		</li>
		<li><img src={spring} width="720" height="450" loading="lazy" decoding="async" alt={$_('opening_story.alt_spring')} /></li>
		<li><img src={lanterns} width="720" height="450" loading="lazy" decoding="async" alt={$_('opening_story.alt_lanterns')} /></li>
		<li><img src={cat} width="900" height="563" loading="lazy" decoding="async" alt={$_('opening_story.alt_cat')} /></li>
	</ul>
</div>

<style>
	.window {
		padding-bottom: 4px;
	}
	.whose {
		display: flex;
		align-items: center;
		gap: 10px;
		height: 54px;
		padding: 0 16px;
	}
	.whose b {
		font: var(--w-t-heading);
	}
	.whose small {
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
	ul {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 4px;
	}
	li {
		position: relative;
		overflow: hidden;
		min-width: 0;
		background: var(--w-raise);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.first {
		grid-column: 1 / -1;
		aspect-ratio: 1200 / 750;
	}
	.dark {
		position: absolute;
		top: 56.833%;
		left: 80.521%;
		width: 6.458%;
		height: auto;
		opacity: 0;
		transition: opacity 0.12s steps(2);
	}
	.out .dark {
		opacity: 1;
	}
	@media (min-width: 760px) {
		.window {
			padding: 0 24px 24px;
		}
		.whose {
			height: 62px;
			padding: 0;
		}
		ul {
			grid-template-columns: 3fr 1fr;
			grid-auto-rows: minmax(0, 1fr);
			gap: 12px;
		}
		li {
			border-radius: 4px;
		}
		.first {
			grid-column: auto;
			grid-row: span 3;
		}
		/* They are as high as a third of the tower, whatever their own shape. */
		li:not(.first) img {
			position: absolute;
			inset: 0;
		}
	}
</style>
