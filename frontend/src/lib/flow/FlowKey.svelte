<!-- What the shapes mean. Only the ones this map uses. -->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import { FORM_OF, outline, thingsOf, tokenPath } from './look';
	import type { FlowDoc, PartKind } from './types';

	let { doc }: { doc: FlowDoc } = $props();

	const KINDS: PartKind[] = ['source', 'chance', 'choice', 'store', 'step', 'rule', 'goal', 'exit'];
	const kinds = $derived(KINDS.filter((kind) => doc.parts.some((part) => part.kind === kind)));
	const fills = $derived(doc.parts.some((part) => part.limit !== undefined || part.kinds || part.every || part.kind === 'choice' || part.takes || part.kind === 'rule'));
</script>

<ul class="key">
	{#each kinds as kind (kind)}
		<li><svg width="20" height="18" viewBox="-10 -9 20 18" aria-hidden="true"><path class="form" d={outline(FORM_OF[kind], kind === 'box' as never ? 9 : FORM_OF[kind] === 'box' ? 9 : 7.5, FORM_OF[kind] === 'box' ? 6 : 7.5)} />{#if kind === 'chance'}<path class="slice" d="M0 0L0 -3.6A3.6 3.6 0 0 1 2.1 2.9Z" />{:else if kind === 'step'}<path class="form" d="M-3 0H3M1 -2L3 0L1 2" />{/if}</svg>{$_(`flow.key_${kind}`)}</li>
	{/each}
	{#each thingsOf(doc) as thing (thing.name)}
		<li><svg width="14" height="18" viewBox="-7 -9 14 18" aria-hidden="true"><path class="tok tok--{thing.token}" d={tokenPath(thing.token)} /></svg>{thing.name}</li>
	{/each}
	{#if fills}<li><svg width="20" height="18" viewBox="-10 -9 20 18" aria-hidden="true"><path class="form" d={outline('round', 7, 7)} /><path class="full" d={outline('round', 7, 7)} pathLength="100" stroke-dasharray="62 200" /></svg>{$_('flow.key_fills')}</li>{/if}
	{#if doc.parts.some((part) => part.planned)}<li><svg width="20" height="18" viewBox="-10 -9 20 18" aria-hidden="true"><path class="form form--planned" d={outline('round', 7.5, 7.5)} /></svg>{$_('flow.key_planned')}</li>{/if}
	{#if doc.parts.some((part) => part.rule) || doc.links.some((link) => link.remark)}<li><svg width="24" height="18" viewBox="-12 -9 24 18" aria-hidden="true"><path class="form form--dots" d="M-11 0H11" /></svg>{$_('flow.key_influence')}</li>{/if}
</ul>

<style>
	.key {
		display: flex;
		flex-wrap: wrap;
		gap: 6px 18px;
		margin: 0;
		padding: 0;
		list-style: none;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.key li {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		margin: 0;
	}
	.key li::before,
	.key li::marker {
		content: none;
	}
	.form {
		fill: none;
		stroke: var(--w-text);
		stroke-width: 1.5;
		stroke-linejoin: round;
		stroke-linecap: round;
	}
	.form--planned {
		stroke-dasharray: 3.6 2.4;
		stroke-linecap: butt;
	}
	.form--dots {
		stroke-dasharray: 0.5 4.4;
		stroke-width: 1.8;
	}
	.slice {
		fill: var(--w-text);
	}
	.full {
		fill: none;
		stroke: var(--flow-1);
		stroke-width: 3;
	}
</style>
