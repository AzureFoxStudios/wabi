<!--
	House rules as a list: write, move, throw out, take ready-made ones, or paste a text that Wabi cuts into
	rules. The set-up of a new server and Settings › Admin show the same. What is stored is one text (ruleText.ts).
-->
<script lang="ts">
	import './rows.css';
	import { tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { dragRows } from './dragRows.svelte';
	import { cutRules, MOST_RULE_TEXT, newRule, rulesToText, type Rule } from './ruleText';

	let { rules, onchange, pasted = $bindable(''), left = $bindable([]) }: {
		rules: Rule[]; onchange: (rules: Rule[]) => void;
		/** What stands in the box for a text of their own. */
		pasted?: string;
		/** Lines of it that didn't look like rules. Nothing is saved before each is a rule or left out. */
		left?: string[];
	} = $props();
	const uid = $props.id();
	/** Each with a text of its own in the language files, and for some a second one (`_more`). */
	const READY = ['kind', 'spam', 'private', 'spoilers', 'right_room', 'adults', 'ask'] as const;
	const MORE = new Set<string>(['kind', 'spam', 'private']);

	let way = $state<'list' | 'paste'>('list');
	let list = $state<HTMLElement | null>(null);
	let said = $state('');
	const cut = $derived(way === 'paste' && pasted.trim() ? cutRules(pasted) : null);
	const size = $derived([...rulesToText(rules)].length), space = $derived(MOST_RULE_TEXT - size);
	const focus = (id: number, what: string) => tick().then(() => list?.querySelector<HTMLElement>(`[data-id="${id}"] ${what}`)?.focus());

	const drag = dragRows<Rule>({
		rows: () => rules, list: () => list,
		change: (next, id) => {
			onchange(next);
			said = $_('house_rules.moved', { values: { at: next.findIndex((rule) => rule.id === id) + 1, all: next.length } });
			void focus(id, '.grip');
		}
	});
	const change = (id: number, what: Partial<Rule>) => onchange(rules.map((rule) => (rule.id === id ? { ...rule, ...what } : rule)));
	function remove(at: number): void {
		const beside = rules[at + 1] ?? rules[at - 1];
		onchange(rules.filter((_rule, index) => index !== at));
		if (beside) void focus(beside.id, '.out');
	}
	function add(): void {
		const rule = newRule();
		onchange([...rules, rule]);
		void focus(rule.id, '.name');
	}
	const has = (name: string) => rules.some((rule) => rule.name.trim() === name);
	function ready(id: string): void {
		const name = $_(`house_rules.${id}`);
		onchange(has(name) ? rules.filter((rule) => rule.name.trim() !== name) : [...rules.filter((rule) => rule.name.trim() || rule.more.trim()), newRule(name, MORE.has(id) ? $_(`house_rules.${id}_more`) : '')]);
	}
	/** Turns the text in the box into rules. False when there is none. */
	export function take(): boolean {
		const { rules: found, left: over } = cutRules(pasted);
		if (!found.length) return false;
		onchange([...rules.filter((rule) => rule.name.trim() || rule.more.trim()), ...found]);
		left = [...left, ...over];
		pasted = '';
		way = 'list';
		void focus(found[0].id, '.name');
		return true;
	}
	/** As high as what stands in it, also where the browser can't do that by itself. */
	function grows(node: HTMLTextAreaElement, _text: string) {
		const fit = () => { if (CSS.supports('field-sizing', 'content')) return; node.style.height = 'auto'; node.style.height = `${node.scrollHeight + 2}px`; };
		fit();
		return { update: () => void tick().then(fit) };
	}
</script>

<div class="house-rules">
	<Segmented label={$_('house_rules.ways')} options={[{ value: 'list', label: $_('house_rules.way_list') }, { value: 'paste', label: $_('house_rules.way_paste') }]} bind:value={way} />
	{#if left.length}
		<div class="left" role="status">
			<p>{$_('house_rules.left', { values: { count: left.length } })}</p>
			<ul>{#each left as line, at (at)}<li><span>{line}</span><button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => { onchange([...rules, newRule(line)]); left = left.filter((_line, index) => index !== at); }}>{$_('house_rules.left_add')}</button></li>{/each}</ul>
			<button type="button" class="w-btn w-btn--sm" onclick={() => (left = [])}>{$_('house_rules.left_drop', { values: { count: left.length } })}</button>
		</div>
	{/if}
	{#if way === 'list'}
		{#if rules.length}
			<ol class="rows" bind:this={list}>
				{#each rules as rule, at (rule.id)}
					<li class="row rule" class:going={drag.from === at} class:line={drag.line?.at === at} class:end={at === rules.length - 1 && drag.line?.at === rules.length} data-row data-id={rule.id}>
						<button type="button" class="grip" aria-label={$_('house_rules.move', { values: { number: at + 1 } })} aria-roledescription="↑ ↓" onpointerdown={(event) => drag.grab(event, at)} onkeydown={(event) => drag.key(event, at)}><Icon name="grip" size={16} /></button>
						<span class="number" aria-hidden="true">{at + 1}</span>
						<span class="words">
							<input class="name" value={rule.name} autocomplete="off" placeholder={$_('house_rules.rule_ph')} aria-label={$_('house_rules.rule', { values: { number: at + 1 } })} oninput={(event) => change(rule.id, { name: event.currentTarget.value })} />
							<textarea class="more" rows="1" value={rule.more} placeholder={$_('house_rules.more_ph')} aria-label={$_('house_rules.more', { values: { number: at + 1 } })} use:grows={rule.more} oninput={(event) => change(rule.id, { more: event.currentTarget.value })}></textarea>
						</span>
						<button type="button" class="out" aria-label={$_('house_rules.remove', { values: { number: at + 1 } })} onclick={() => remove(at)}><Icon name="x" size={16} /></button>
					</li>
				{/each}
			</ol>
		{/if}
		{#if size > MOST_RULE_TEXT}<p class="wrong" role="alert">{$_('house_rules.too_long', { values: { most: MOST_RULE_TEXT, now: size } })}</p>{:else if space < 2000}<p class="space" role="status">{$_('house_rules.space', { values: { count: space } })}</p>{/if}
		<button type="button" class="w-btn w-btn--sm write" onclick={add}><Icon name="plus" size={14} />{$_('house_rules.add')}</button>
		<p class="cap" id="{uid}-ready">{$_('house_rules.ready')}</p>
		<div class="chips" role="group" aria-labelledby="{uid}-ready">
			{#each READY as id (id)}{@const on = has($_(`house_rules.${id}`))}<button type="button" class="chip" aria-pressed={on} onclick={() => ready(id)}><Icon name={on ? 'check' : 'plus'} size={13} />{$_(`house_rules.${id}`)}</button>{/each}
		</div>
	{:else}
		<textarea class="w-field paste" rows="8" bind:value={pasted} aria-label={$_('house_rules.paste_label')} placeholder={$_('house_rules.paste_ph')}></textarea>
		{#if cut?.left.length}<div class="left"><p>{$_('house_rules.left', { values: { count: cut.left.length } })}</p><ul>{#each cut.left as line, at (at)}<li><span>{line}</span></li>{/each}</ul></div>{/if}
		<div class="use"><button type="button" class="w-btn w-btn--primary w-btn--sm" disabled={!cut?.rules.length} onclick={take}>{$_('house_rules.paste_use', { values: { count: cut?.rules.length ?? 0 } })}</button>{#if cut?.rules.length}<span>{$_('house_rules.paste_after')}</span>{/if}</div>
	{/if}
	<p class="sr-only" aria-live="polite">{said}</p>
</div>

<style>
	.house-rules { display: grid; justify-items: start; gap: 12px; }
	.rows { box-sizing: border-box; width: 100%; }
	.rule { align-items: start; }
	.rule :is(.grip, .out) { height: 34px; }
	.number { padding-top: 7px; color: var(--w-accent); font: 600 calc(15px * var(--w-fs, 1)) / 1.35 var(--w-serif); text-align: center; }
	.words { display: grid; min-width: 0; padding-block: 2px 4px; }
	.rows .name { font-weight: 500; }
	.rows .more { display: block; padding-block: 2px 4px; resize: none; field-sizing: content; overflow: hidden; color: var(--w-mute); font-size: calc(13.5px * var(--w-fs, 1)); }
	.space { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.cap { margin: 4px 0 -4px; color: var(--w-mute); font: var(--w-t-small); }
	.chips { display: flex; flex-wrap: wrap; gap: 7px; }
	.chip { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 4px 12px; border: 1px dashed var(--w-line-strong); border-radius: 20px; background: none; color: var(--w-mute); font: var(--w-t-small); text-align: start; cursor: pointer; }
	.chip:hover { border-style: solid; color: var(--w-text); }
	.chip[aria-pressed='true'] { border: 1px solid var(--w-accent); color: var(--w-text); }
	.chip:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.paste { box-sizing: border-box; width: 100%; height: auto; min-height: 180px; padding-block: 10px; resize: vertical; }
	.use { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; color: var(--w-mute); font: var(--w-t-small); }
	.left { display: grid; justify-items: start; gap: 8px; box-sizing: border-box; width: 100%; padding: 12px 14px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: var(--radius-md); font: var(--w-t-small); }
	.left p { margin: 0; font: var(--w-t-label-sm); }
	.left ul { display: grid; gap: 4px; width: 100%; margin: 0; padding: 0; list-style: none; }
	.left li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; color: var(--w-mute); overflow-wrap: anywhere; }
	.wrong { margin: 0; color: var(--w-danger); font: var(--w-t-small); }
	@media (pointer: coarse) { .chip, .write { min-height: 40px; } .rule :is(.grip, .out) { height: 44px; } .number { padding-top: 10px; } .rows .more, .paste { font-size: 16px; } }
</style>
