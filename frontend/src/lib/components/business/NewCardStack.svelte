<script lang="ts">
	import { untrack } from 'svelte';
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import { _ } from '$lib/i18n';
	import type { CardBatch } from '$lib/business/projectCardQueue';
	import type { KanbanColumn, TodoStatus } from '$lib/business/types';
	import Icon from '../ui/Icon.svelte';

	type Card = { taskId: string; title: string; status: TodoStatus; createdByUserId: number };
	let { batch, tasks, columns, creatorName, onOpen, onExit, onDismiss }: {
		batch: CardBatch | null;
		tasks: Card[];
		columns: KanbanColumn[];
		creatorName: (id: number) => string;
		onOpen: (id: string) => void;
		onExit: () => void;
		onDismiss: (shown: string[]) => void;
	} = $props();

	const hintId = $props.id();
	let deck: HTMLButtonElement = $state();
	let dismiss: HTMLButtonElement = $state();
	let width = $state(0);
	let hovering = $state(false);
	let focused = $state(false);
	let touching = $state(false);
	const busy = $derived(hovering || focused || touching);
	let shown = $state.raw<string[]>([]);
	let pending = $state(0);
	/** A batch came while the stack was in use, and waits. */
	let waiting = $state(false);
	let announcement = $state('');
	let sequence = $state(0);
	let landing = $state.raw<CardBatch | null>(null);
	let temporary = $state<string | null>(null);
	let cursor = $state(0);
	let offset = $state(0);
	let edge = $state(0);

	// Resolve the IDs against each fresh snapshot so edits and moves stay current.
	const byId = $derived(new Map(tasks.map(task => [task.taskId, task])));
	const cards = $derived(shown.map(id => byId.get(id)).filter((card): card is Card => !!card));
	const active = $derived(Math.min(cursor, cards.length - 1));
	// Leave at least a finger-width of each neighbour exposed. With room to
	// spare the tabs carry a title, otherwise just a number and status dot.
	const faceWidth = $derived(Math.min(width, Math.max(160, Math.min(280, width * .52))));
	const capacity = $derived(1 + Math.floor((width - faceWidth) / (width < 500 ? 44 : 116)));
	const first = $derived(Math.max(0, Math.min(offset, cards.length - capacity, active),
		active - capacity + 1));
	const visible = $derived(cards.slice(first, first + capacity));
	const compact = $derived(width - faceWidth < 96 * (visible.length - 1));

	function present(next: CardBatch, animate: boolean) {
		temporary = next.transient ? next.added[0] : null;
		shown = temporary ? [temporary, ...next.queue] : next.queue;
		landing = animate && next.added.length ? next : null;
		cursor = offset = pending = 0;
		waiting = false;
	}

	$effect(() => {
		const next = batch;
		if (!next) {
			shown = [];
			pending = 0;
			waiting = false;
			temporary = null;
			landing = null;
			announcement = '';
			return;
		}
		untrack(() => {
			if (next.added.length) {
				announcement = countLabel(next.added.length);
				sequence++;
			}
			if (busy) { pending += next.added.length; waiting = true; }
			else present(next, true);
		});
	});

	// Removing the tray (including on a failed poll) can skip leave/blur.
	$effect(() => {
		if (!cards.length) {
			hovering = focused = touching = false;
			edge = 0;
		}
	});

	$effect(() => {
		if (!busy && waiting && batch) present(batch, false);
	});

	// A card entering the visible window later must never repeat its landing.
	$effect(() => {
		if (!landing) return;
		const timer = setTimeout(() => landing = null, 680);
		return () => clearTimeout(timer);
	});

	$effect(() => {
		const id = temporary;
		if (!id || busy) return;
		const timer = setTimeout(() => {
			shown = shown.filter(item => item !== id);
			temporary = null;
			cursor = offset = 0;
		}, 2400);
		return () => clearTimeout(timer);
	});

	function countLabel(n: number) {
		return n === 1 ? $_('spb.one_new_card') : $_('spb.new_cards', { values: { n } });
	}
	function column(card: Card) {
		return columns.find(item => item.id === card.status)?.label ?? '';
	}
	function describe(card: Card) {
		return $_('spb.preview_card', { values: {
			title: card.title, column: column(card), name: creatorName(card.createdByUserId)
		} });
	}

	function select(index: number) {
		cursor = Math.max(0, Math.min(cards.length - 1, index));
		offset = Math.max(cursor - capacity + 1, Math.min(first, cursor));
	}

	function pointed(event: MouseEvent) {
		const slot = (event.target as Element).closest<HTMLElement>('[data-index]');
		return slot ? Number(slot.dataset.index) : active;
	}

	function browse(event: PointerEvent) {
		if (event.pointerType === 'touch') {
			if (!touching) return;
			const delta = startX - event.clientX;
			if (Math.abs(delta) > 12) swiped = true;
			if (swiped) select(startIndex + Math.round(delta / 44));
			return;
		}
		hovering = true;
		select(pointed(event));
		const bounds = deck.getBoundingClientRect();
		edge = event.clientX < bounds.left + 24 ? -1 : event.clientX > bounds.right - 24 ? 1 : 0;
	}

	$effect(() => {
		if (!edge || !hovering || capacity >= cards.length) return;
		const timer = setInterval(() => select(active + edge), 250);
		return () => clearInterval(timer);
	});

	let startX = 0;
	let startIndex = 0;
	let pressedId: string;
	let swiped = false;
	let opened = false;
	function start(event: PointerEvent) {
		// Pointer capture redirects a tap to the deck. Remember which card it hit.
		pressedId = cards[pointed(event)]?.taskId;
		swiped = false;
		if (event.pointerType !== 'touch') return;
		touching = true;
		startX = event.clientX;
		startIndex = active;
		deck.setPointerCapture(event.pointerId);
	}
	function open(event: MouseEvent) {
		if (event.detail && swiped) return;
		// The card's window gives the focus back when it closes. That is nobody browsing here,
		// and new cards would wait behind the stack for as long as it lasts.
		opened = true;
		hovering = touching = false;
		onOpen(event.detail && pressedId ? pressedId : cards[active].taskId);
	}

	function focusin() {
		if (!opened) focused = true;
		opened = false;
	}

	function clear() {
		const seen = shown;
		onExit();
		shown = [];
		hovering = focused = touching = false;
		onDismiss(seen);
	}

	// The deck and its dismiss action form one roving Tab stop.
	function keydown(event: KeyboardEvent) {
		edge = 0;
		if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') focused = true;
		switch (event.key) {
			case 'ArrowLeft': case 'ArrowUp':
				if (event.target === dismiss) deck.focus();
				else select(active - 1);
				break;
			case 'ArrowRight': case 'ArrowDown':
				if (active === cards.length - 1) dismiss.focus();
				else select(active + 1);
				break;
			case 'Home': deck.focus(); select(0); break;
			case 'End': deck.focus(); select(cards.length - 1); break;
			case 'Escape': onExit(); break;
			case 'Delete': clear(); break;
			default: return;
		}
		event.preventDefault();
		event.stopPropagation();
	}
</script>

<div class="sr-only" role="status" aria-atomic="true">{#key sequence}<span>{announcement}</span>{/key}</div>
{#if cards.length}
	<div class="tray" class:reduced={$accessibilityReducedMotion} role="toolbar" tabindex="-1" aria-label={countLabel(cards.length)}
		onpointerenter={e => hovering = e.pointerType !== 'touch'}
		onpointerleave={() => { hovering = false; edge = 0; }}
		onfocusin={focusin}
		onfocusout={e => focused = e.currentTarget.contains(e.relatedTarget as Node | null)}
		onkeydown={keydown}>
		<div class="summary" aria-hidden="true">
			<span class="label"><Icon name="layers" size={16} /><span>{countLabel(cards.length)}</span></span>
			<span class="position">{active + 1} / {cards.length}</span>
			{#if pending}<span class="pending">+{pending}</span>{/if}
		</div>
		<span class="sr-only" id={hintId}>{$_('spb.queue_keys')}</span>
		<button class="deck" type="button" bind:this={deck} bind:clientWidth={width}
			class:browsing={busy && !edge && !landing}
			style:max-width={`${280 + (cards.length - 1) * 176}px`}
			aria-label={`${active + 1} / ${cards.length} · ${describe(cards[active])}`} aria-describedby={hintId}
			onpointermove={browse} onpointerleave={() => edge = 0}
			onpointerdown={start} onpointerup={() => touching = false} onpointercancel={() => touching = false}
			onclick={open}>
			{#each visible as card, local (card.taskId)}
				{@const index = first + local}
				{@const selected = index === active}
				{@const order = landing?.added.indexOf(card.taskId) ?? -1}
				<span class="slot" data-index={index} class:selected class:after={index > active} class:compact={!selected && compact}
					style:flex-basis={selected ? `${faceWidth}px` : '0px'} style:--depth={Math.min(3, Math.abs(index - active))}
					style:z-index={capacity - Math.abs(index - active)} aria-hidden="true">
					<span class="face" class:slam={order >= 0 && landing?.slam} class:fade={order >= 0 && !landing?.slam}
						style:--delay={`${Math.min(order, 5) * 80}ms`}>
						<span class="title">{!selected && compact ? index + 1 : card.title}</span>
						<span class="meta">
							<span class="lane"><span class="dot" data-status={card.status}></span>{selected || !compact ? column(card) : ''}</span>
							{#if selected}<span class="author"><Icon name="user" size={13} />{creatorName(card.createdByUserId)}</span>{/if}
						</span>
					</span>
				</span>
			{/each}
		</button>
		<button type="button" class="w-ibtn dismiss" tabindex="-1" bind:this={dismiss}
			title={$_('spb.dismiss_queue')} aria-label={$_('spb.dismiss_queue')} onclick={clear}>
			<Icon name="x" />
		</button>
	</div>
{/if}

<style>
	.tray {
		container-type:inline-size; flex:none; display:flex; align-items:center; justify-content:center;
		gap:clamp(4px, 1vw, 12px); padding:8px clamp(4px, 1.2vw, 16px); border-top:var(--w-bw) solid var(--w-line);
		background:var(--w-bg2); color:var(--w-text);
	}
	.summary { position:relative; flex:0 0 144px; min-width:0; display:grid; gap:4px; }
	.label { display:flex; align-items:center; gap:8px; font:var(--w-t-label-sm); }
	.label :global(svg) { color:var(--w-accent); }
	.position { margin-inline-start:24px; color:var(--w-mute); font:var(--w-t-mono); }
	.pending {
		position:absolute; inset:auto 0 0 auto; font:var(--w-t-mono); border-radius:var(--w-pill);
		padding:1px 6px; color:var(--w-on-accent); background:var(--w-accent);
	}
	.deck {
		flex:1; min-width:0; height:calc(80px * var(--w-fs) + 6px); padding:0; background:none; border:0;
		display:flex; isolation:isolate; text-align:start; color:inherit; cursor:pointer;
		touch-action:pan-y; user-select:none;
	}
	.slot { position:relative; flex:1 1 0; min-width:0; }
	.slot.selected:not(:only-child) { flex-grow:0; }
	.face {
		position:absolute; inset:calc(12px + var(--depth) * 4px) -16px 0 0; padding:4px 24px 4px 10px; pointer-events:none;
		display:flex; flex-direction:column; justify-content:center; gap:3px;
		border:var(--w-bw) solid var(--w-line-strong); border-radius:var(--radius-md);
		background:var(--w-lift); box-shadow:var(--w-shadow-1); overflow:hidden;
		transform-origin:bottom center;
	}
	.after .face { inset-inline:-16px 0; padding-inline:24px 10px; }
	.compact .face { padding-inline:0 16px; align-items:center; }
	.compact.after .face { padding-inline:16px 0; }
	.compact .title { font:var(--w-t-mono); }
	.compact .dot { margin:0; }
	.selected .face {
		inset:8px 0 0; padding-inline:12px; background:var(--w-raise);
		border-color:var(--w-accent); box-shadow:var(--w-shadow-1);
	}
	.deck:focus-visible { outline:none; }
	.deck:focus-visible .selected .face { outline:2px solid var(--w-accent); outline-offset:2px; }
	.title { font:var(--w-t-label); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
	.selected .title {
		white-space:normal; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; line-clamp:2;
		overflow-wrap:anywhere; font-weight:700;
	}
	.meta { display:flex; align-items:center; gap:10px; color:var(--w-mute); font:var(--w-t-caption); }
	.lane, .author { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
	.dot {
		display:inline-block; width:7px; height:7px; margin-inline-end:5px; border-radius:var(--w-avr);
		background:var(--w-faint); vertical-align:middle;
	}
	.dot[data-status='todo'] { background:var(--w-info); }
	.dot[data-status='in_progress'] { background:var(--w-warn); }
	.dot[data-status='done'] { background:var(--w-ok); }
	.author :global(svg) { vertical-align:middle; margin-inline-end:4px; }
	.dismiss { flex:none; width:44px; height:44px; }
	@container (max-width: 560px) {
		.summary { flex-basis:50px; justify-items:center; }
		.label span { display:none; }
		.position { margin:0; white-space:nowrap; font:var(--w-t-micro); }
		.pending { inset:0 auto auto; }
		.selected .face { padding-inline:8px; }
		.meta { gap:6px; }
	}
	.sr-only { position:absolute; width:1px; height:1px; padding:0; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }

	@media (prefers-reduced-motion: no-preference) {
		.tray:not(.reduced) .browsing .slot { transition:flex-basis 165ms var(--w-ease), flex-grow 165ms var(--w-ease); }
		.tray:not(.reduced) .face { transition:translate 195ms cubic-bezier(.22,1.4,.36,1), top 165ms var(--w-ease), rotate 165ms var(--w-ease), border-color 140ms var(--w-ease); }
		.tray:not(.reduced) .browsing .slot:not(.selected) .face { rotate:calc(var(--depth) * -.55deg); }
		.tray:not(.reduced) .browsing .slot.after .face { rotate:calc(var(--depth) * .55deg); }
		.tray:not(.reduced) .deck:is(:hover,:focus-visible) .selected .face { translate:0 -8px; }
		.tray:not(.reduced) .slam { animation:impact 220ms var(--delay) backwards; }
		.tray:not(.reduced) .fade { animation:appear 160ms ease-out backwards; }
	}
	@keyframes impact {
		0% { transform:translateY(-46px) rotate(-2deg); opacity:0; animation-timing-function:cubic-bezier(.48,0,.9,.62); }
		18% { opacity:1; }
		64% { transform:translateY(0) scale(1.025,.96); animation-timing-function:ease-out; }
		79% { transform:translateY(-3px); animation-timing-function:ease-in; }
		100% { transform:none; }
	}
	@keyframes appear { from { opacity:0; } }
</style>
