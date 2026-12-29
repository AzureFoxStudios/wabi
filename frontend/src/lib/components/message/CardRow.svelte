<!--
	Project cards in one row, like a hand of cards: each newer one lies over the older. The card
	something just happened to is open in front; a mouse, the arrow keys or a tap bring another out.
	A card is drawn from the board's own record, so it moves on with the work, and whoever claims it
	is stamped on it. Pressing the front card opens it on the board.
	Used under a line that says who made them: in the Discussion (StreamCards) and in Activity.
-->
<script lang="ts" module>
	/** Rows somebody asked to see whole, by their first card. The next message moves a row; it stays whole. */
	const whole = new Set<string>();
</script>

<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import { _ } from '$lib/i18n';
	import { navigateToRef } from '$lib/navigateToRef';
	import { playOnce } from '$lib/playOnce';
	import { frontCard, workerOf, type CardsLive, type ProjectCard } from '$lib/projectCards';
	import { inkFor } from '$lib/theme/identity';

	let { cards, live, surface, nameOf, colorOf }: {
		cards: ProjectCard[];
		live: CardsLive;
		/** Where the row is. A card falls once on each surface, not once for all of them. */
		surface: string;
		nameOf: (id: number) => string;
		colorOf: (id: number) => string | null;
	} = $props();

	/** Far more than fit; only keeps a very old project from drawing hundreds at once. */
	const LIMIT = 40;
	let all = $state(untrack(() => whole.has(cards[0]?.taskId)));
	const hidden = $derived(all ? 0 : Math.max(0, cards.length - LIMIT));
	const shown = $derived(hidden ? cards.slice(hidden) : cards);

	/** The card a person brought forward; otherwise the one something happened to last. */
	let picked = $state<string | null>(null);
	const front = $derived(shown.find((card) => card.taskId === picked) ?? frontCard(shown, live.latest));
	const frontAt = $derived(shown.indexOf(front));

	const COLUMN: Record<string, string> = {
		ideas: 'insights.status_ideas', todo: 'project_schedule.to_do',
		in_progress: 'project_detail.figure_in_progress', done: 'login.wizard.step_done'
	};
	const column = (card: ProjectCard) => $_(COLUMN[card.status] ?? COLUMN.todo);
	const claimed = (worker: number) => $_('spb.has_claimed', { values: { name: nameOf(worker) } });
	function describe(card: ProjectCard): string {
		const worker = workerOf(card);
		return [card.title, column(card), ...(worker ? [claimed(worker)] : [])].join(' · ');
	}
	/** Cards that came together land one after the other. */
	const delay = (id: string) => `${Math.min(live.landed.get(id) ?? 0, 5) * 80}ms`;

	let row = $state<HTMLElement>();
	// The front card is in view, also when the row is longer than the page. Only this row scrolls.
	$effect(() => {
		const id = front?.taskId;
		void shown.length;
		// Under a mouse the row must hold still.
		if (!row || !id || untrack(() => hovering)) return;
		const item = row.children[untrack(() => frontAt) + (untrack(() => hidden) ? 1 : 0)] as HTMLElement | undefined;
		if (item) row.scrollLeft = item.offsetLeft + item.offsetWidth - row.clientWidth + 24;
	});

	// Animate the face while the button keeps its final hit area.
	let previous: string | undefined;
	$effect.pre(() => {
		const id = front?.taskId;
		const list = row;
		const changed = previous && previous !== id;
		previous = id;
		if (!list || !changed || $accessibilityReducedMotion ||
			document.documentElement.dataset.motion === 'reduce' ||
			matchMedia('(prefers-reduced-motion: reduce)').matches) return;

		const faces = Array.from(list.querySelectorAll<HTMLElement>('.paper'));
		const before = faces.map(face => face.getBoundingClientRect());
		let cancelled = false;
		const playing: Animation[] = [];
		void tick().then(() => {
			if (cancelled || !list.isConnected) return;
			const after = faces.map(face => face.getBoundingClientRect());
			faces.forEach((face, i) => {
				const to = after[i];
				if (!to.width || !before[i].width) return;
				const raised = face.parentElement?.dataset.card === id;
				const x = Math.max(-64, Math.min(64, before[i].left - to.left));
				if (!raised && !x && before[i].width === to.width) return;
				const scale = Math.max(.84, Math.min(1.1, before[i].width / to.width));
				const frames = [
					{ transform: `translate(${x}px, ${before[i].top - to.top}px) scaleX(${scale})` },
					...(raised ? [{ transform: 'translateY(-4px)', offset: .68 }] : []),
					{ transform: 'none' }
				];
				playing.push(face.animate(frames, { duration: raised ? 200 : 155, easing: 'cubic-bezier(.2,.75,.3,1)' }));
			});
		});
		return () => { cancelled = true; playing.forEach(animation => animation.cancel()); };
	});

	let hovering = $state(false);
	// What a finger brought out goes back when something happens to a card; what the mouse or the keys are on stays.
	$effect(() => {
		void live.latest;
		untrack(() => { if (!hovering && !row?.contains(document.activeElement)) picked = null; });
	});
	let wasFront = false;
	function press(card: ProjectCard) {
		wasFront = card === front;
	}
	function activate(event: MouseEvent, card: ProjectCard) {
		// A finger on a covered card first brings it out, so its title can be read. Lifting it ends its
		// hover before the click comes, so nothing may move then: the click would land on the neighbour.
		if (event.detail && !wasFront) { picked = card.taskId; return; }
		void navigateToRef({ kind: 'project_card', channelId: card.channelId, taskId: card.taskId });
	}
	function keydown(event: KeyboardEvent) {
		const to = { ArrowLeft: frontAt - 1, ArrowRight: frontAt + 1, Home: 0, End: shown.length - 1 }[event.key];
		if (to === undefined) return;
		event.preventDefault();
		const next = shown[Math.max(0, Math.min(shown.length - 1, to))];
		picked = next.taskId;
		row?.querySelector<HTMLElement>(`[data-card="${CSS.escape(next.taskId)}"]`)?.focus({ preventScroll: true });
	}
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<ul class="row" class:still={$accessibilityReducedMotion} bind:this={row} onkeydown={keydown}
	onpointerleave={(event) => { if (event.pointerType !== 'touch') { hovering = false; picked = null; } }}
	onfocusout={(event) => { if (!hovering && !event.currentTarget.contains(event.relatedTarget as Node | null)) picked = null; }}>
	{#if hidden}
		<li class="rest"><button type="button" aria-label={$_(hidden === 1 ? 'spb.earlier_card' : 'spb.earlier_cards', { values: { n: hidden } })} onclick={() => { all = true; whole.add(cards[0].taskId); }}>+{hidden}</button></li>
	{/if}
	{#each shown as card, index (card.taskId)}
		{@const worker = workerOf(card)}
		<li class:front={card === front} class:after={index > frontAt}
			style:z-index={index > frontAt ? shown.length - index : index + 1 + (card === front ? shown.length : 0)}
			use:playOnce={{ name: 'land', id: `${surface}:${card.taskId}`, due: live.landed.has(card.taskId) }} style:--delay={delay(card.taskId)}>
			<button type="button" class="card" data-card={card.taskId} data-status={card.status} tabindex={card === front ? 0 : -1}
				aria-label={describe(card)} title={card === front ? undefined : card.title}
				onpointerenter={(event) => { if (event.pointerType !== 'touch') { hovering = true; picked = card.taskId; } }}
				onpointerdown={() => press(card)} onclick={(event) => activate(event, card)}>
				<span class="paper">
					<span class="title">{card.title}</span>
					<span class="foot">
						{#if worker}
							{#key worker}
								<span class="stamp" use:playOnce={{ name: 'press', id: `${surface}:${card.taskId}:${worker}:${card.updatedAtMicros}`, due: live.stamped.has(card.taskId) }} style={$inkFor(colorOf(worker))}>
									<span class="disc">{(nameOf(worker).trim().charAt(0) || '?').toUpperCase()}</span>
									<span class="who">{claimed(worker)}</span>
								</span>
							{/key}
						{:else}
							<span class="lane"><span class="dot"></span><span class="word">{column(card)}</span></span>
						{/if}
					</span>
				</span>
			</button>
		</li>
	{/each}
</ul>

<style>
	/* Scrolling sideways also cuts off above, so the row reaches up over the line for a card to fall through. */
	.row {
		isolation:isolate; min-width:0; position:relative; display:flex; margin:-34px -8px 0 0; padding:42px 8px 6px 0; list-style:none;
		overflow-x:auto; overflow-y:hidden; overscroll-behavior-x:contain; scrollbar-width:none; pointer-events:none;
	}
	.row::-webkit-scrollbar { display:none; }
	li { container:held / inline-size; position:relative; flex:1 1 0; min-width:44px; max-width:132px; height:calc(80px * var(--w-fs)); }
	li.front { flex:0 0 min(240px, 74%); max-width:none; }
	.rest { flex:0 0 44px; }
	.card { position:absolute; inset:6px -18px 0 0; padding:0; background:none; border:0; pointer-events:auto; cursor:pointer; touch-action:pan-x pan-y; }
	.after .card { inset:6px 0 0 -18px; }
	.front .card { inset:0; }
	.paper, .rest button {
		position:absolute; inset:6px -18px 0 0; box-sizing:border-box; min-width:0; min-height:0; margin:0; padding:8px 24px 8px 10px;
		display:flex; flex-direction:column; justify-content:space-between; gap:4px; text-align:start; cursor:pointer; pointer-events:auto;
		border:var(--w-bw) solid var(--w-line-strong); border-radius:var(--radius-md); background:var(--w-lift);
		box-shadow:var(--w-shadow-1); color:var(--w-mute); overflow:hidden; touch-action:pan-x pan-y;
	}
	.rest button { justify-content:center; font:var(--w-t-mono); }
	/* Brought out from the middle: the newer ones slide under it from the other side. */
	.paper { inset:0; pointer-events:none; transform-origin:left center; }
	.after .paper { padding-inline:26px 8px; }
	.front .paper { padding:10px 12px; background:var(--w-raise); border-color:var(--w-accent); color:var(--w-text); }
	.card:focus-visible .paper, .rest button:focus-visible { outline:2px solid var(--w-accent); outline-offset:-2px; }
	.title { font:var(--w-t-label); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
	.front .title {
		white-space:normal; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; line-clamp:2; overflow-wrap:anywhere; font-weight:600;
	}
	.foot { display:flex; min-width:0; }
	.lane { display:flex; align-items:center; gap:5px; min-width:0; font:var(--w-t-caption); color:var(--w-mute); }
	.word { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
	.dot { flex:none; width:7px; height:7px; border-radius:var(--w-avr); background:var(--w-faint); }
	[data-status='todo'] .dot { background:var(--w-info); }
	[data-status='in_progress'] .dot { background:var(--w-warn); }
	[data-status='done'] .dot { background:var(--w-ok); }
	/* Pressed on by hand: the ink of whoever took the card, a little off straight. Covered, only its seal shows. */
	.stamp { box-sizing:border-box; min-width:0; max-width:100%; display:inline-flex; align-items:center; gap:6px; color:var(--ink, var(--w-text)); font:var(--w-t-caption); font-weight:600; }
	.front .stamp { padding:2px 8px 2px 2px; border:1.5px solid var(--ink, var(--w-line-strong)); border-radius:var(--radius-md); transform:rotate(-1.5deg); }
	.disc {
		flex:none; display:grid; place-items:center; width:18px; height:18px; border-radius:var(--w-avr);
		background:var(--disc, var(--w-lift)); color:var(--on, var(--w-text)); font:600 calc(10px * var(--w-fs)) / 1 var(--w-serif);
	}
	.who { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
	li:not(.front) .who { display:none; }
	/* A sliver of a card: the start of its title and its colour. */
	@container held (max-width: 72px) {
		.paper { padding-inline-end:20px; }
		.title { text-overflow:clip; }
		.word { display:none; }
	}

	@media (prefers-reduced-motion: no-preference) {
		.row:not(.still) li:global([data-play='land']) { animation:card-land 260ms var(--delay) backwards; }
		.row:not(.still) .stamp:global([data-play='press']) { animation:stamp-press 240ms backwards; }
	}
	@keyframes card-land {
		0% { transform:translateY(-40px) rotate(-2deg); opacity:0; animation-timing-function:cubic-bezier(.48,0,.9,.62); }
		18% { opacity:1; }
		64% { transform:translateY(0) scale(1.025,.96); animation-timing-function:ease-out; }
		79% { transform:translateY(-3px); animation-timing-function:ease-in; }
		100% { transform:none; }
	}
	@keyframes stamp-press {
		0% { transform:rotate(6deg) scale(1.7); opacity:0; animation-timing-function:cubic-bezier(.5,0,.9,.6); }
		65% { transform:rotate(-1.5deg) scale(.94); opacity:1; }
		100% { transform:rotate(-1.5deg); }
	}
</style>
