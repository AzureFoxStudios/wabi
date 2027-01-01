<script lang="ts">
	import { tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import { activeTool, boardStore, elements, selection } from '$lib/whiteboard/boardStore';
	import type { BoardElement, FlowLinkElement, FlowNodeElement, FlowRole } from '$lib/whiteboard/elementTypes';
	import { FLOW_COLORS, FLOW_ICONS } from '$lib/whiteboard/flowDraw';
	import {
		canLink, FLOW_MAX, FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH, FLOW_ROLES, flowAmount, flowLimit, flowRate, flowStart,
		isFlowLink, isFlowNode, leadsNowhere, readFlowMap
	} from '$lib/whiteboard/flowMap';
	import { buildStarter, FLOW_STARTERS, type FlowStarter } from '$lib/whiteboard/flowParts';
	import { freeRoom, showFlow } from '$lib/whiteboard/flowFit';
	import { flowNameWanted, flowRole, joinFlowNodes, placeFlowNode } from '$lib/whiteboard/flowTool';
	import { sendFromBoard } from '$lib/flow/make';
	import Icon from './ui/Icon.svelte';
	import Select from './ui/Select.svelte';

	let root: HTMLDivElement;
	let nameField = $state<HTMLInputElement | null>(null);
	/** Typing in one field is one step to take back. */
	let typing = '';

	const nodes = $derived($elements.filter(isFlowNode));
	const links = $derived($elements.filter(isFlowLink));
	const chosen = $derived($selection.size === 1 ? $elements.find((el) => $selection.has(el.id)) : undefined);
	const node = $derived(isFlowNode(chosen) ? chosen : null);
	const link = $derived(isFlowLink(chosen) ? chosen : null);
	const nowhere = $derived(!!node && links.length > 0 && leadsNowhere(readFlowMap($elements)).has(node.id));
	const nameOf = (id: string): string => {
		const el = nodes.find((one) => one.id === id);
		return el ? el.label || $_(`wb.flow_${el.role}`) : '';
	};
	const linkName = (one: FlowLinkElement) => `${nameOf(one.fromId)} → ${nameOf(one.toId)}`;
	const targets = $derived(
		node ? nodes.filter((el) => canLink(node, el) && !links.some((one) => one.fromId === node.id && one.toId === el.id)).map((el) => ({ value: el.id, label: nameOf(el.id) })) : []
	);
	const onBoard = $derived([
		...nodes.map((el) => ({ value: el.id, label: nameOf(el.id), group: $_('wb.flow_parts') })),
		...links.filter((one) => nameOf(one.fromId) && nameOf(one.toId)).map((one) => ({ value: one.id, label: linkName(one), group: $_('wb.flow_links') }))
	]);

	$effect(() => {
		if (!$flowNameWanted) return;
		flowNameWanted.set(false);
		// A frame later: the press on the board that asked for it still has to move focus there first.
		void tick().then(() => requestAnimationFrame(() => { nameField?.focus(); nameField?.select(); }));
	});

	function edit(el: BoardElement, field: string, partial: Partial<FlowNodeElement> | Partial<FlowLinkElement>): void {
		const key = `${el.id} ${field}`;
		boardStore.updateElement(el.id, partial as Partial<BoardElement>, { recordHistory: typing !== key });
		typing = key;
	}

	/** A field that is empty for a moment, while somebody types, changes nothing. */
	function number(event: Event, min: number, apply: (n: number) => void, empty?: number): void {
		const field = event.currentTarget as HTMLInputElement;
		if (field.value === '') {
			if (empty !== undefined && !field.validity.badInput) apply(empty);
			return;
		}
		const n = Math.floor(Number(field.value));
		if (Number.isFinite(n)) apply(Math.min(FLOW_MAX, Math.max(min, n)));
	}

	function setRate(el: FlowNodeElement, rate: number): void {
		const outs = links.filter((one) => one.fromId === el.id);
		// With a single link the source and its link mean the same number.
		if (outs.length === 1 && flowAmount(outs[0]) === flowRate(el) && rate > 0) {
			const key = `${el.id} rate`;
			boardStore.updateElementsBatch([{ id: el.id, partial: { rate } as Partial<BoardElement> }, { id: outs[0].id, partial: { amount: rate } as Partial<BoardElement> }], { recordHistory: typing !== key });
			typing = key;
		} else edit(el, 'rate', { rate });
	}

	/** The chosen parts, or the whole map. Nothing else of the board goes along. */
	function send(): void {
		const some = nodes.filter((el) => $selection.has(el.id)).map((el) => el.id);
		void sendFromBoard($elements, (role) => $_(`wb.flow_${role}`), some.length > 1 ? new Set(some) : undefined);
	}

	/** The middle of what is in view, on the board. */
	function middle(): { x: number; y: number } {
		const { viewport } = $boardStore;
		const room = freeRoom(root);
		return { x: viewport.x + (room.x + room.width / 2) / viewport.zoom, y: viewport.y + (room.y + room.height / 2) / viewport.zoom };
	}

	/** Puts a part down without a pointer: beside the chosen one, or in the middle of what is in view. */
	function add(): void {
		const x = node ? node.x + node.width / 2 + FLOW_NODE_WIDTH + 116 : middle().x;
		let y = node ? node.y + node.height / 2 : middle().y;
		const taken = () => nodes.some((el) => Math.abs(el.x + el.width / 2 - x) < FLOW_NODE_WIDTH && Math.abs(el.y + el.height / 2 - y) < FLOW_NODE_HEIGHT);
		while (taken()) y += FLOW_NODE_HEIGHT + 40;
		placeFlowNode($flowRole, x, y);
		showFlow(root, nodes);
	}

	function start(starter: FlowStarter): void {
		let { x, y } = middle();
		// A second map goes under what is there.
		if (nodes.length) y = Math.max(...nodes.map((el) => el.y + el.height)) + 220;
		const top = $elements.reduce((max, el) => Math.max(max, el.zIndex), 0) + 1;
		const made = buildStarter(starter, x, y, top, (key) => $_(`wb.flow_part_${key}`), (key) => $_(`wb.flow_thing_${key}`));
		boardStore.addFlowMap(made);
		const parts = made.filter(isFlowNode);
		boardStore.select(parts.map((el) => el.id));
		showFlow(root, parts);
	}
</script>

<div class="flow" bind:this={root}>
	{#if $activeTool === 'flow'}
		<div class="flow-roles" role="radiogroup" aria-label={$_('wb.flow_parts')}>
			{#each FLOW_ROLES as role (role)}
				<label class="flow-role" style:--role={FLOW_COLORS[role]} title={$_(`wb.flow_${role}_tip`)}>
					<input type="radio" name="flow-role" value={role} checked={$flowRole === role} onchange={() => flowRole.set(role as FlowRole)} />
					<svg viewBox="0 0 24 24" aria-hidden="true"><path d={FLOW_ICONS[role]} /></svg>
					<span>{$_(`wb.flow_${role}`)}</span>
				</label>
			{/each}
		</div>
		<button type="button" class="w-btn" onclick={add}><Icon name="plus" size={16} /><span>{$_('wb.flow_add')}</span></button>
		{#if onBoard.length}
			<Select ariaLabel={$_('wb.flow_on_board')} placeholder={$_('wb.flow_on_board')} options={onBoard} value={chosen?.id ?? ''} controlled onchange={(id) => { boardStore.select([id]); showFlow(root, nodes.filter((el) => el.id === id)); }} />
		{/if}
	{/if}

	{#if node}
		<div class="flow-fields">
			<label><span>{$_('wb.flow_name')}</span><input class="w-field" bind:this={nameField} value={node.label} maxlength="80" oninput={(event) => edit(node, 'label', { label: event.currentTarget.value })} onblur={() => (typing = '')} /></label>
			{#if node.role === 'source'}
				<label><span>{$_('wb.flow_rate')}</span><input class="w-field" type="number" inputmode="numeric" min="0" max={FLOW_MAX} value={flowRate(node)} oninput={(event) => number(event, 0, (rate) => setRate(node, rate))} onblur={() => (typing = '')} /></label>
			{:else if node.role === 'store'}
				<label><span>{$_('wb.flow_start')}</span><input class="w-field" type="number" inputmode="numeric" min="0" max={FLOW_MAX} value={flowStart(node)} oninput={(event) => number(event, 0, (start) => edit(node, 'start', { start }))} onblur={() => (typing = '')} /></label>
				<label><span>{$_('wb.flow_limit')}</span><input class="w-field" type="number" inputmode="numeric" min="1" max={FLOW_MAX} placeholder={$_('wb.flow_no_limit')} value={flowLimit(node) === Infinity ? '' : flowLimit(node)} oninput={(event) => number(event, 1, (limit) => edit(node, 'limit', { limit }), 0)} onblur={() => (typing = '')} /></label>
			{/if}
			{#if targets.length}
				<div class="flow-field"><span>{$_('wb.flow_link_to')}</span><Select ariaLabel={$_('wb.flow_link_to')} placeholder="…" options={targets} value="" controlled onchange={(id) => joinFlowNodes(node.id, id)} /></div>
			{/if}
		</div>
		{#if nowhere}<p class="flow-hint">{$_('wb.flow_nowhere')}</p>{/if}
	{:else if link}
		<p class="flow-title">{linkName(link)}</p>
		<div class="flow-fields">
			<label><span>{$_('wb.flow_rate')}</span><input class="w-field" type="number" inputmode="numeric" min="1" max={FLOW_MAX} value={flowAmount(link)} oninput={(event) => number(event, 1, (amount) => edit(link, 'amount', { amount }))} onblur={() => (typing = '')} /></label>
			<label><span>{$_('wb.flow_resource')}</span><input class="w-field" value={link.resource ?? ''} maxlength="40" oninput={(event) => edit(link, 'resource', { resource: event.currentTarget.value })} onblur={() => (typing = '')} /></label>
		</div>
	{/if}
	{#if node || link}
		<button type="button" class="w-btn w-btn--quiet" onclick={() => boardStore.deleteElements([(node ?? link)!.id])}><Icon name="trash" size={16} /><span>{$_('common.delete')}</span></button>
	{/if}

	{#if links.length}<button type="button" class="w-btn" onclick={send}><Icon name="send" size={16} /><span>{$_('flow.send')}</span></button>{/if}

	{#if $activeTool === 'flow'}
		<details class="flow-starters">
			<summary>{$_('wb.flow_starters')}</summary>
			<div>
				{#each FLOW_STARTERS as starter (starter)}
					<button type="button" class="w-btn" onclick={() => start(starter)}>{$_(`wb.flow_starter_${starter}`)}</button>
				{/each}
			</div>
		</details>
	{/if}
</div>

<style>
	.flow {
		display: grid;
		gap: 10px;
	}
	.flow-roles {
		display: grid;
		grid-template-columns: repeat(5, minmax(0, 1fr));
		gap: 2px;
	}
	.flow-role {
		position: relative;
		display: grid;
		justify-items: center;
		gap: 3px;
		padding: 6px 0;
		border-radius: var(--radius-sm);
		color: var(--w-mute);
		font: var(--w-t-micro);
		cursor: pointer;
	}
	.flow-role input {
		position: absolute;
		inset: 0;
		margin: 0;
		opacity: 0;
		cursor: pointer;
	}
	.flow-role svg {
		width: 18px;
		height: 18px;
		padding: 5px;
		border-radius: var(--radius-sm);
		background: var(--role);
		fill: none;
		stroke: #fff;
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.flow-role span {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.flow-role:has(input:checked) {
		background: var(--w-raise);
		color: var(--w-text);
	}
	.flow-role:has(input:focus-visible) {
		outline: 2px solid var(--w-accent);
	}
	.flow-fields {
		display: grid;
		gap: 6px;
	}
	.flow-fields label,
	.flow-field {
		display: grid;
		grid-template-columns: 72px minmax(0, 1fr);
		align-items: center;
		gap: 8px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.flow-fields input {
		box-sizing: border-box;
		width: 100%;
		min-width: 0;
	}
	.flow-title,
	.flow-hint {
		margin: 0;
		overflow-wrap: anywhere;
		font: var(--w-t-small);
	}
	.flow-hint {
		color: var(--w-warn);
	}
	.flow-starters summary {
		color: var(--w-mute);
		font: var(--w-t-small);
		cursor: pointer;
	}
	.flow-starters div {
		display: grid;
		gap: 4px;
		margin-top: 6px;
	}
</style>
