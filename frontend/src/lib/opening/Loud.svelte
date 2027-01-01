<!-- The voice room "Loud Room". Three are in there, and Theo walks in when somebody looks. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { clockwork, CREW, watchSight, type Who } from './crew';
	import Face from './Face.svelte';
	import { motion } from './motion.svelte';

	const PEOPLE: Who[] = ['mira', 'jun', 'amara', 'theo'];
	let box: HTMLElement;
	let seen = $state(false);
	let came = $state(false);
	let talks = $state<Who | null>('amara');
	const complete = $derived(came || !motion.runs);

	const arrival = clockwork([[1100, () => (came = true)]], false);
	const voices = clockwork([[2600, () => (talks = null)], [700, () => (talks = 'jun')], [1900, () => (talks = 'mira')], [2400, () => (talks = null)], [1100, () => (talks = 'amara')]]);

	onMount(() => watchSight(box, 0.6, (now) => (seen = now)));
	$effect(() => {
		const all = [arrival, voices];
		if (seen && motion.runs) for (const one of all) one.go();
		return () => { for (const one of all) one.stop(); };
	});
</script>

<div class="window" bind:this={box}>
	<p class="name"><em></em><b>{$_('opening_story.room_loud')}</b><small>{$_('opening_story.people', { values: { count: complete ? 4 : 3 } })}</small></p>
	<ul>
		{#each PEOPLE as who (who)}
			<li class:waits={who === 'theo' && !complete}><Face {who} size="var(--face)" talks={talks === who} /><span>{CREW[who].name}</span></li>
		{/each}
	</ul>
	<p class="bar" aria-hidden="true"><Icon name="mic" /><Icon name="headphones" /><Icon name="videoOff" /><Icon name="screen" /><Icon name="more" /><span><Icon name="phoneOff" /><b>{$_('opening_story.leave')}</b></span></p>
</div>

<style>
	.window {
		--face: min(64px, 100%);
		padding-bottom: 24px;
	}
	.name {
		display: flex;
		align-items: center;
		gap: 10px;
		height: 54px;
		padding: 0 16px;
	}
	em {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--w-online);
	}
	.name b {
		font: var(--w-t-heading);
	}
	.name small {
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
	ul {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		justify-content: center;
		gap: 8px;
		padding: 26px 10px 34px;
		font: var(--w-t-label);
		text-align: center;
	}
	li {
		display: grid;
		justify-items: center;
		align-content: start;
		gap: 12px;
		transition: opacity 0.4s, transform 0.6s cubic-bezier(0.2, 1.3, 0.4, 1);
	}
	li :global(.face b) {
		font-size: 26px;
	}
	.waits {
		opacity: 0;
		transform: translateX(60px);
	}
	.bar {
		display: flex;
		align-items: center;
		gap: 20px;
		width: max-content;
		max-width: calc(100% - 24px);
		height: 50px;
		margin: 0 auto;
		padding: 0 7px 0 22px;
		border: 1px solid var(--w-line-strong);
		border-radius: 25px;
		background: var(--w-raise);
	}
	.bar > span {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		height: 36px;
		padding: 0 14px;
		border: 1px solid color-mix(in srgb, var(--w-danger) 60%, transparent);
		border-radius: 18px;
		color: var(--w-danger);
		font: var(--w-t-label);
	}
	.bar b {
		font-weight: inherit;
	}
	@media (max-width: 400px) {
		.bar b {
			display: none;
		}
	}
	@media (min-width: 760px) {
		.window {
			--face: 88px;
		}
		.name {
			padding: 0 24px;
		}
		ul {
			grid-template-columns: repeat(4, 104px);
			gap: 44px;
			padding: 34px 24px 44px;
		}
		.bar {
			gap: 26px;
		}
	}
</style>
