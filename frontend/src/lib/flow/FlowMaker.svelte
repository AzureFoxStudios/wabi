<!-- Write a map and watch it run. What is written here goes nowhere until a button says so. -->
<script lang="ts">
	import { _ } from 'svelte-i18n';
	import { tick, untrack } from 'svelte';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { prefersReducedMotion } from '$lib/motion/reducedMotion';
	import { FLOW_EXAMPLES } from './examples';
	import { confirmAction } from '$lib/confirm';
	import { copyMap } from './copy';
	import { insideFence } from './fences';
	import FlowForm from './FlowForm.svelte';
	import FlowStage from './FlowStage.svelte';
	import { openFlowSender } from './make';
	import { FlowRun } from './run.svelte';
	import { readFlowText, type FlowMistake } from './text';
	import { PART_KINDS, type FlowDoc, type FlowViewName, type PartKind } from './types';

	let { source = '', put, kept, onclose }: { source?: string; put?: (source: string) => boolean; kept?: string | null; onclose: () => void } = $props();

	const calm = prefersReducedMotion() || document.documentElement.dataset.motion === 'reduce';
	const HELP = [
		['pass', 'Tap -> Bucket: 2 water'], ['source', 'source Tap: 1 every 2-4 rounds'], ['store', 'store Bucket: limit 10, start 3'], ['step', 'step Kitchen: takes 3 rounds'],
		['chance', 'chance Dice\nDice -> Win: 1 in 6'], ['choice', 'choice Shop\nShop -> Hat: 20 coins, first 5'], ['rule', 'rule Full: when Bucket over 8, stop Tap'],
		['dial', 'dial Price: 20 coins, 5-50\nShop -> Hat: {Price} coins'], ['number', 'number water at the end: Bucket at the end'], ['chart', 'chart Water: Bucket, marks Garden'],
		['clock', 'round: 10 min\nlength: 7 days'], ['looks', 'goal Moon base: planned, at 2 3, "one day"\nMoon base ..> Tap: "helps"']
	] as const;

	const first = FLOW_EXAMPLES[0].text;
	let text = $state(untrack(() => (source.trim() ? `${source.trim()}\n` : first)));
	/** What stood there before a ready-made map took its place. */
	let mine = $state(untrack(() => (source.trim() ? text : '')));
	let picked = $state(untrack(() => (source.trim() ? 'mine' : FLOW_EXAMPLES[0].key) as string));
	let field = $state<HTMLTextAreaElement | null>(null);
	let side = $state<'write' | 'see'>('write');
	let view = $state<FlowViewName>();
	let trying = $state<boolean>();
	let copied = $state(false);
	let gone = $state(false);

	let mistakes = $state.raw<FlowMistake[]>([]);
	let run = $state.raw<FlowRun | null>(null);
	/** What `run` was made from. */
	let drawn = '';

	/** `other`: another map, not a change to this one. */
	function read(other = false): void {
		const reading = readFlowText(text);
		mistakes = reading.mistakes;
		const empty = mistakes.some((one) => one.why === 'empty' || one.why === 'long');
		// While somebody types, the last map that worked stays.
		if (empty ? !text.trim() : text !== drawn) show(empty ? null : reading.doc, other);
	}
	function show(doc: FlowDoc | null, other: boolean): void {
		const next = doc && new FlowRun(doc, calm);
		if (run && !other) next?.follow(run);
		run?.see(false);
		drawn = text;
		run = next;
		run?.see(true, true);
	}
	untrack(read);
	$effect(() => {
		void text;
		const timer = setTimeout(() => untrack(read), 350);
		return () => clearTimeout(timer);
	});
	$effect(() => (run?.playing ? run.play() : undefined));
	$effect(() => () => untrack(() => run?.see(false)));

	/** The part that was just added: its line, and its name as the line below it says it. */
	let fresh: { line: number; kind: PartKind; from: string; name: string } | null = null;

	function start(key: string): void {
		fresh = null;
		if (picked === 'mine') mine = text;
		picked = key;
		text = key === 'mine' ? mine : (FLOW_EXAMPLES.find((one) => one.key === key)?.text ?? '');
		view = trying = undefined;
		read(true);
	}
	function typed(): void {
		picked = 'mine';
		if (text.includes('```') || text.includes('~~~')) text = insideFence(text);
		if (!fresh || !field) return;
		// Its name is being typed over: the line that leads to it goes along.
		const lines = text.split('\n');
		const name = lines[fresh.line]?.startsWith(`${fresh.kind} `) ? lines[fresh.line].slice(fresh.kind.length + 1).split(':')[0].trim() : null;
		if (name === null || lines[fresh.line + 1] !== `${fresh.from} -> ${fresh.name}`) fresh = null;
		else if (name && name !== fresh.name) {
			fresh.name = name;
			lines[fresh.line + 1] = `${fresh.from} -> ${name}`;
			const { selectionStart, selectionEnd } = field;
			text = field.value = lines.join('\n');
			field.setSelectionRange(selectionStart, selectionEnd);
		}
	}

	/** A new part at the end, joined to the last one that can give it something, with its name ready to type over. */
	async function add(kind: PartKind): Promise<void> {
		const { doc } = readFlowText(text);
		const has = new Set(doc.parts.map((part) => part.id.toLowerCase()));
		const word = $_(`flow.new_${kind}`);
		let name = word;
		for (let n = 2; has.has(name.toLowerCase()); n++) name = `${word} ${n}`;
		const giving = doc.parts.filter((part) => !['exit', 'goal', 'rule'].includes(part.kind)).at(-1);
		const store = doc.parts.find((part) => part.kind === 'store');
		const from = doc.parts.find((part) => part.kind === 'source');
		const says: Record<PartKind, string> = {
			source: ': 1 every 2 rounds', store: ': limit 10', step: '', chance: '', choice: '', exit: '', goal: '',
			rule: store && from ? `: when ${store.id} over 10, stop ${from.id}` : ''
		};
		const line = `${kind} ${name}${says[kind]}`;
		const link = giving && kind !== 'source' && kind !== 'rule' ? `\n${giving.id} -> ${name}` : '';
		const before = text.trimEnd();
		text = `${before}${before ? '\n\n' : ''}${line}${link}\n`;
		picked = 'mine';
		fresh = link ? { line: text.trimEnd().split('\n').length - 2, kind, from: giving!.id, name } : null;
		read();
		side = 'write';
		await tick();
		select(text.lastIndexOf(line) + kind.length + 1, name.length);
	}
	function select(from: number, long: number): void {
		if (!field) return;
		field.focus();
		field.setSelectionRange(from, from + long);
		// Into view: the box itself does not follow a selection.
		field.scrollTop = ((text.slice(0, from).split('\n').length - 3) / text.split('\n').length) * field.scrollHeight;
	}
	async function goToLine(line: number): Promise<void> {
		side = 'write';
		await tick();
		const lines = text.split('\n');
		select(lines.slice(0, line - 1).reduce((sum, one) => sum + one.length + 1, 0), lines[line - 1]?.length ?? 0);
	}

	const nothing = $derived(!run || mistakes.some((one) => one.why === 'empty' || one.why === 'long'));
	function done(): void {
		if (put!(text)) onclose();
		else gone = true;
	}
	const send = () => void openFlowSender({ source: text, onsent: onclose });
	/** The last text that is somewhere else too, so closing loses nothing. */
	let safe = untrack(() => text);
	let asking = false;
	async function leave(): Promise<void> {
		const written = picked === 'mine' ? text : mine;
		if (!written.trim() || written.trim() === safe.trim() || FLOW_EXAMPLES.some((one) => one.text.trim() === written.trim())) return onclose();
		if (asking) return;
		asking = true;
		const sure = await confirmAction({ title: $_('flow.leave'), body: $_('flow.leave_text'), confirm: $_('flow.leave_yes'), cancel: $_('flow.leave_no'), danger: true });
		asking = false;
		if (sure) onclose();
	}
	async function copy(event: MouseEvent & { currentTarget: HTMLElement }): Promise<void> {
		const what = text;
		if (!(await copyMap(what, event.currentTarget))) return;
		safe = what;
		copied = true;
		setTimeout(() => (copied = false), 1600);
	}
</script>

<BaseModal isOpen onClose={leave} width="1120px" title={$_('flow.map')} closeLabel={$_('flow.close')} closeOnScrim={false} panelClass="flow-maker" padded>
	<div class="maker" data-side={side}>
		<div class="sides"><Segmented label={$_('flow.map')} options={[{ value: 'write', label: $_('flow.write') }, { value: 'see', label: $_('flow.see') }]} bind:value={side} /></div>
		<div class="write">
			<div class="row" role="group" aria-label={$_('flow.start_from')}>
				<span class="lead">{$_('flow.start_from')}</span>
				{#if mine || picked === 'mine'}<button type="button" class="chip" aria-pressed={picked === 'mine'} onclick={() => start('mine')}>{$_('flow.start_mine')}</button>{/if}
				{#each FLOW_EXAMPLES as one (one.key)}<button type="button" class="chip" aria-pressed={picked === one.key} onclick={() => start(one.key)}>{$_(`flow.start_${one.key}`)}</button>{/each}
			</div>
			<textarea class="w-field text" bind:this={field} bind:value={text} oninput={typed} spellcheck="false" autocapitalize="off" autocomplete="off" aria-label={$_('flow.text')}></textarea>
			{#if mistakes.length}
				<ul class="mistakes" aria-live="polite">{#each mistakes.slice(0, 6) as one, i (i)}<li><button type="button" onclick={() => goToLine(one.line)}><b>{$_('flow.line', { values: { n: one.line } })}</b> {$_(`flow.mistake_${one.why}`, { values: { what: one.what } })}</button></li>{/each}</ul>
			{/if}
			<div class="row" role="group" aria-label={$_('flow.add')}>
				<span class="lead">{$_('flow.add')}</span>
				{#each PART_KINDS as kind (kind)}<button type="button" class="chip chip--part" title={$_(`flow.kind_${kind}`)} onclick={() => add(kind)}><FlowForm {kind} />{$_(`flow.new_${kind}`)}</button>{/each}
			</div>
			<details class="help">
				<summary>{$_('flow.help')}</summary>
				<dl>{#each HELP as [key, line] (key)}<dt><code>{line}</code></dt><dd>{$_(`flow.help_${key}`)}</dd>{/each}</dl>
			</details>
		</div>
		<div class="see">
			{#if run}{#key run}<FlowStage {run} mode="card" bind:view bind:trying />{/key}{:else}<p class="none">{$_('flow.mistake_empty')}</p>{/if}
		</div>
	</div>
	<footer class="w-dialog__foot" slot="footer">
		{#if gone}<span class="gone" role="alert">{$_('flow.place_gone')}</span>{:else if kept}<span class="gone" id="flow-kept">{kept}</span>{/if}
		<button type="button" class="w-btn w-btn--quiet copy" onclick={copy}><Icon name={copied ? 'check' : 'copy'} size={16} /><span>{$_(copied ? 'flow.copied' : 'flow.copy_text')}</span></button>
		<button type="button" class="w-btn" class:w-btn--primary={!put || gone} disabled={nothing || !!kept} aria-describedby={kept ? 'flow-kept' : undefined} onclick={send}>{$_('flow.send')}</button>
		{#if put && !gone}<button type="button" class="w-btn w-btn--primary" disabled={nothing} onclick={done}>{$_('flow.put_in')}</button>{/if}
	</footer>
</BaseModal>

<style>
	.maker {
		display: grid;
		grid-template-columns: minmax(0, 5fr) minmax(0, 6fr);
		gap: 24px;
		align-items: start;
		padding-bottom: 20px;
	}
	.sides {
		display: none;
	}
	.write {
		display: grid;
		gap: 12px;
		min-width: 0;
	}
	.see {
		position: sticky;
		top: 0;
		min-width: 0;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px;
	}
	.lead {
		margin-inline-end: 4px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-height: 28px;
		padding: 3px 11px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: 999px;
		background: none;
		color: var(--w-mute);
		font: var(--w-t-label-sm);
		cursor: pointer;
	}
	.chip:hover {
		border-color: var(--w-line-strong);
		color: var(--w-text);
	}
	.chip[aria-pressed='true'] {
		border-color: var(--w-line-strong);
		background: var(--w-raise);
		color: var(--w-text);
	}
	.chip:focus-visible,
	.mistakes button:focus-visible {
		outline: 2px solid var(--w-accent);
	}
	.chip--part {
		padding-inline-start: 7px;
	}
	.text {
		box-sizing: border-box;
		width: 100%;
		height: min(46vh, 430px);
		min-height: 220px;
		padding: 10px 12px;
		font-family: var(--w-mono);
		font-size: 13px;
		line-height: 1.6;
		tab-size: 2;
		resize: vertical;
	}
	.mistakes {
		display: grid;
		gap: 2px;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.mistakes button {
		padding: 2px 0;
		border: 0;
		background: none;
		color: var(--w-warn);
		font: var(--w-t-small);
		text-align: start;
		cursor: pointer;
	}
	.help {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.help summary {
		cursor: pointer;
	}
	.help dl {
		display: grid;
		gap: 2px;
		margin: 8px 0 0;
	}
	.help dt {
		margin-top: 8px;
		color: var(--w-text);
	}
	.help dd {
		margin: 0;
	}
	.help code {
		padding: 0;
		background: none;
		font-family: var(--w-mono);
		font-size: 12px;
		white-space: pre-wrap;
	}
	.none {
		margin: 0;
		padding: 32px 20px;
		border: var(--w-bw) dashed var(--w-line-strong);
		border-radius: var(--radius-lg);
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.copy {
		margin-inline-end: auto;
	}
	.gone {
		color: var(--w-warn);
		font: var(--w-t-small);
	}
	@media (max-width: 860px) {
		.maker {
			grid-template-columns: minmax(0, 1fr);
			gap: 14px;
		}
		.sides {
			display: block;
		}
		.maker[data-side='write'] .see,
		.maker[data-side='see'] .write {
			display: none;
		}
		.see {
			position: static;
		}
		.text {
			height: 38vh;
			/* Smaller and a phone zooms in when somebody taps it. */
			font-size: 16px;
		}
	}
	@media (pointer: coarse) {
		.chip {
			min-height: 38px;
		}
		.mistakes button {
			padding-block: 8px;
		}
	}
</style>
