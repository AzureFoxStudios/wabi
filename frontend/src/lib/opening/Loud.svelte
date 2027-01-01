<!-- The voice room "Loud Room", as Theo has it: Mira shares her screen, he walks in when somebody looks, and listens to the Lounge as well. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { clockwork, CREW, watchSight, type Who } from './crew';
	import Face from './Face.svelte';
	import { motion } from './motion.svelte';
	import Raft from './Raft.svelte';

	const PEOPLE: Who[] = ['mira', 'jun', 'amara', 'theo'];
	const LOUNGE: Who[] = ['nora', 'leo', 'iris'];
	let box: HTMLElement;
	let seen = $state(false);
	let came = $state(false);
	let talks = $state<Who | null>('amara');
	const complete = $derived(came || !motion.runs);

	const arrival = clockwork([[1100, () => (came = true)]], false);
	const voices = clockwork([[2600, () => (talks = null)], [700, () => (talks = 'jun')], [1900, () => (talks = 'mira')], [2400, () => (talks = null)], [1100, () => (talks = 'leo')], [1700, () => (talks = 'amara')]]);

	onMount(() => watchSight(box, (now) => (seen = now)));
	$effect(() => {
		const all = [arrival, voices];
		if (seen && motion.runs) for (const one of all) one.go();
		return () => { for (const one of all) one.stop(); };
	});
</script>

<div class="window" bind:this={box}>
	<p class="name"><em></em><b>{$_('opening_story.room_loud')}</b><small>{$_('opening_story.people', { values: { count: complete ? 4 : 3 } })}</small></p>
	<div class="call">
		<div class="screen"><Raft /><p aria-hidden="true"><Icon name="screen" size={14} />{CREW.mira.name}</p></div>
		<ul>
			{#each PEOPLE as who (who)}
				<li class:waits={who === 'theo' && !complete} aria-hidden={(who === 'theo' && !complete) || undefined}><Face {who} size="var(--face)" talks={talks === who} /><span>{CREW[who].name}</span></li>
			{/each}
		</ul>
	</div>
	<p class="bar" aria-hidden="true"><Icon name="mic" /><Icon name="headphones" /><Icon name="videoOff" /><Icon name="screen" /><Icon name="more" /><span><Icon name="phoneOff" /><b>{$_('opening_story.leave')}</b></span></p>
	<p class="next">
		<Icon name="voice" size={16} />{$_('opening_story.room_lounge')}<em></em>
		<span class="faces">{#each LOUNGE as who (who)}<Face {who} size={26} talks={talks === who} />{/each}</span>
		<span class="ear"><Icon name="headphones" size={16} />{$_('opening_story.listening')}</span>
	</p>
</div>

<style>
	.window {
		--face: min(56px, 100%);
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
	.screen {
		position: relative;
		margin: 0 12px;
		overflow: hidden;
		border-radius: 8px;
		background: #1b2a49;
	}
	.screen p {
		position: absolute;
		bottom: 8px;
		left: 8px;
		display: flex;
		align-items: center;
		gap: 7px;
		padding: 3px 9px;
		border-radius: 5px;
		background: rgb(11 18 38 / 0.78);
		color: #fff;
		font: var(--w-t-small);
	}
	ul {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		justify-content: center;
		gap: 8px;
		padding: 20px 10px 22px;
		font: var(--w-t-label);
		text-align: center;
	}
	li {
		display: grid;
		justify-items: center;
		align-content: start;
		gap: 10px;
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
	.next {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 10px;
		min-height: 54px;
		margin-top: 22px;
		padding: 10px 16px;
		border-top: 1px solid var(--w-line);
		font: var(--w-t-label);
	}
	.next > :global(svg) {
		color: var(--w-mute);
	}
	.faces {
		display: flex;
		gap: 8px;
		margin-left: 6px;
	}
	.ear {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-left: auto;
		color: var(--w-accent);
	}
	@media (max-width: 400px) {
		.bar b {
			display: none;
		}
	}
	@media (min-width: 760px) {
		.window {
			--face: 72px;
		}
		.name,
		.next {
			padding-inline: 24px;
		}
		.screen {
			margin: 0 24px;
		}
		ul {
			grid-template-columns: repeat(4, 104px);
			gap: 24px;
			padding: 24px 24px 26px;
		}
		.bar {
			gap: 26px;
		}
	}
	@media (min-width: 1180px) {
		.call {
			display: grid;
			grid-template-columns: minmax(0, 1fr) 252px;
			align-items: center;
			padding-bottom: 24px;
		}
		.screen {
			margin-right: 0;
		}
		ul {
			grid-template-columns: repeat(2, minmax(0, 1fr));
			gap: 34px 8px;
			padding: 0 14px;
		}
	}
</style>
