<!-- What a player does, step by step. The step that is being done now is lit. -->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import { untrack } from 'svelte';
	import FlowDrawing from './FlowDrawing.svelte';
	import type { Shape, Wire } from './layout';
	import { outline } from './look';
	import type { FlowRun } from './run.svelte';

	let { run }: { run: FlowRun } = $props();

	const { doc } = untrack(() => run);
	const loop = doc.loop!;
	const shapes: Shape[] = loop.steps.map((step) => ({ id: step.name, form: step.choice ? 'diamond' : 'round', name: step.name, note: step.note, ...(step.at ? { at: step.at } : {}) }));
	const wires: Wire[] = loop.links.map((link, i) => ({ id: String(i), from: link.from, to: link.to, kind: link.remark ? 'hint' : 'flow', label: link.label }));
	const stepOf = new Map(loop.steps.map((step) => [step.name, step]));

	const doing = $derived.by(() => {
		const { net } = run.tape;
		const now = net.doing?.[Math.floor(run.round) % net.cycle] ?? -1;
		return now >= 0 ? net.doings[now] : null;
	});
	/** A step that names a part is lit for a moment whenever that part gets something. */
	const lately = $derived.by(() => {
		const { tape, frame } = run;
		const lit = new Set<string>();
		for (const step of loop.steps) {
			const i = step.when ? tape.net.parts.findIndex((part) => part.id.toLowerCase() === step.when!.toLowerCase()) : -1;
			if (i < 0) continue;
			for (let f = frame; f > 0 && f > frame - 4; f--) for (let e = tape.from[f]; e < tape.from[f + 1]; e++) if (tape.what[e] >= 0 && tape.net.to[tape.what[e]] === i && run.round - tape.at[f] < 12) lit.add(step.name);
		}
		return lit;
	});
	const lit = (name: string) => {
		const when = stepOf.get(name)?.when;
		if (!when) return false;
		return (doing !== null && doing.toLowerCase() === when.toLowerCase()) || lately.has(name);
	};
	/** Nobody is playing: the step without a sign of its own that everything leads to. */
	const away = $derived(doing === null && run.tape.net.doing !== null ? loop.steps.filter((step) => !step.when && !step.choice).at(-1)?.name : null);
</script>

<FlowDrawing {shapes} {wires} label={loop.name || $_('flow.view_loop')} planned={() => false}>
	{#snippet shape(one, placed)}
		{@const now = lit(one.id) || away === one.id}
		<path class={['step', stepOf.get(one.id)?.planned && 'is-planned', now && 'is-now']} d={outline(one.form, placed.w, placed.h)} />
		{#if now}<circle class="here" r="5" />{/if}
	{/snippet}
</FlowDrawing>

<style>
	.step {
		fill: var(--flow-fill);
		stroke: var(--w-text);
		stroke-width: 1.7;
		stroke-linejoin: round;
		transition: fill var(--w-dur-2) var(--w-ease), stroke var(--w-dur-2) var(--w-ease);
	}
	.step.is-planned {
		stroke-dasharray: 5 3.5;
	}
	.step.is-now {
		fill: color-mix(in srgb, var(--flow-1) 26%, var(--flow-paper));
		stroke: var(--flow-1);
		stroke-width: 3;
	}
	.here {
		fill: var(--flow-1);
	}
</style>
