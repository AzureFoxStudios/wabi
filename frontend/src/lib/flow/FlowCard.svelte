<!-- A flow map out of a message or a page: reads the text, plays it, and opens it big. -->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import { onMount, untrack } from 'svelte';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { prefersReducedMotion } from '$lib/motion/reducedMotion';
	import { asBlock } from './fences';
	import FlowStage from './FlowStage.svelte';
	import { openFlowMaker } from './make';
	import { FlowRun } from './run.svelte';
	import { readFlowText } from './text';

	let { source, mode = 'card', kept }: { source: string; mode?: 'card' | 'page'; kept?: () => string | null | undefined } = $props();

	const { doc, mistakes } = untrack(() => readFlowText(source));
	const empty = mistakes.some((one) => one.why === 'empty' || one.why === 'long');
	const calm = prefersReducedMotion() || document.documentElement.dataset.motion === 'reduce';
	const run = empty ? null : new FlowRun(doc, calm);
	// Standing still it shows a moment in which something is going on, not a row of zeros.
	if (run && calm) run.goTo(Math.round(run.tape.rounds * 0.3));

	let host = $state<HTMLElement | null>(null);
	let big = $state(false);
	let near = $state(false);
	let copied = $state(false);

	onMount(() => {
		if (!host) return;
		// Enough of it to follow, or as much as the window has room for.
		const observer = new IntersectionObserver(([entry]) => (near = entry.isIntersecting && (entry.intersectionRatio > 0.35 || entry.intersectionRect.height > innerHeight * 0.4)), { threshold: [0, 0.1, 0.2, 0.36, 0.5] });
		observer.observe(host);
		return () => {
			observer.disconnect();
			run?.see(false);
		};
	});
	$effect(() => run?.see(near || big));
	$effect(() => (run?.playing ? run.play() : undefined));

	async function copy() {
		await navigator.clipboard?.writeText(asBlock(source)).then(() => {
			copied = true;
			setTimeout(() => (copied = false), 1600);
		}, () => {});
	}
</script>

<div class="flow-host" bind:this={host}>
	{#if run}
		{#if big}<div class="behind"></div>{/if}
		{#if !big}
			<FlowStage {run} {mode}>
				{#snippet actions()}
					<span class="actions">
						<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('flow.own_copy')} title={$_('flow.own_copy')} onclick={() => void openFlowMaker({ source, kept: kept?.() })}><Icon name="pencil" size={16} /></button>
						<button type="button" class="w-ibtn w-ibtn--sm" aria-label={copied ? $_('flow.copied') : $_('flow.copy')} title={$_('flow.copy')} onclick={copy}><Icon name={copied ? 'check' : 'copy'} size={16} /></button>
						{#if mode === 'card'}<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('flow.open_big')} title={$_('flow.open_big')} onclick={() => (big = true)}><Icon name="expand" size={16} /></button>{/if}
					</span>
				{/snippet}
			</FlowStage>
		{/if}
		{#if big}
			<BaseModal isOpen onClose={() => (big = false)} width="920px" title={doc.title || $_('flow.map')} subtitle={doc.about} closeLabel={$_('flow.close')} padded>
				<FlowStage {run} mode="page" titled={false} />
			</BaseModal>
		{/if}
	{:else}
		<pre class="flow-raw">{source}</pre>
	{/if}
	{#if mistakes.length}
		<details class="mistakes">
			<summary>{$_('flow.mistakes', { values: { n: mistakes.length } })}</summary>
			<ul>{#each mistakes as one, i (i)}<li>{$_('flow.line', { values: { n: one.line } })}: {$_(`flow.mistake_${one.why}`, { values: { what: one.what } })}</li>{/each}</ul>
		</details>
	{/if}
</div>

<style>
	.flow-host {
		width: 100%;
	}
	.behind {
		min-height: 320px;
	}
	.actions {
		display: flex;
		flex: none;
		gap: 2px;
	}
	.flow-raw {
		overflow-x: auto;
		white-space: pre-wrap;
	}
	.mistakes {
		margin-top: 8px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.mistakes summary {
		cursor: pointer;
	}
	.mistakes ul {
		margin: 4px 0 0;
		padding-inline-start: 18px;
	}
</style>
