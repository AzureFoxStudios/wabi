<!-- What the signs mean. Only the ones this map uses. -->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import FlowForm from './FlowForm.svelte';
	import { thingsOf } from './look';
	import { tokenPath } from './signs';
	import type { FlowDoc, PartKind } from './types';

	let { doc }: { doc: FlowDoc } = $props();

	const has = (...kinds: PartKind[]) => doc.parts.some((part) => kinds.includes(part.kind));
	const SIGNS: { kind: PartKind; of: PartKind[]; says: string }[] = [
		{ kind: 'source', of: ['source'], says: 'source' },
		{ kind: 'chance', of: ['chance', 'choice'], says: 'decides' },
		{ kind: 'store', of: ['store', 'goal'], says: 'store' },
		{ kind: 'step', of: ['step'], says: 'step' },
		{ kind: 'exit', of: ['exit'], says: 'exit' }
	];
</script>

<ul class="key">
	{#each SIGNS.filter(({ of }) => has(...of)) as { kind, says } (kind)}
		<li><span class="sign"><FlowForm {kind} /></span>{$_(`flow.key_${says}`)}</li>
	{/each}
	{#each thingsOf(doc) as thing (thing.name)}
		<li><svg width="18" height="18" viewBox="-9 -9 18 18" aria-hidden="true"><path class="tok tok--{thing.token}" d={tokenPath(thing.token)} /></svg>{thing.name}</li>
	{/each}
	{#if doc.parts.some((part) => part.planned)}<li><span class="sign"><FlowForm kind="store" planned /></span>{$_('flow.key_planned')}</li>{/if}
	{#if has('rule') || doc.links.some((link) => link.remark)}<li><svg width="26" height="18" viewBox="0 0 26 18" aria-hidden="true"><path class="dotted" d="M1 9H25" /></svg>{$_('flow.key_influence')}</li>{/if}
</ul>

<style>
	.key {
		display: flex;
		flex-wrap: wrap;
		gap: 6px 20px;
		margin: 0;
		padding: 0;
		list-style: none;
		color: var(--w-mute);
		font: 400 calc(13px * var(--w-fs)) / calc(19px * var(--w-fs)) var(--w-sans);
	}
	.key li {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		margin: 0;
	}
	.key li::before,
	.key li::marker {
		content: none;
	}
	.sign {
		display: contents;
		color: var(--w-text);
	}
	.dotted {
		fill: none;
		stroke: var(--flow-line);
		stroke-width: 1.6;
		stroke-dasharray: 3 5;
	}
</style>
