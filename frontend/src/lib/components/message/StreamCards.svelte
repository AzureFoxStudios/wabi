<!--
	Cards made in this project, at the point of the conversation where they were made. One line says
	who made them; under it they lie in one row like a hand of cards, each newer one over the older.
	The card something just happened to is open in front. A card is drawn from the board's own record,
	so it moves on with the work, and whoever claims it is stamped on it.
	Not a message: no reactions, no reply, no unread count. Pressing the front card opens the board.
-->
<script lang="ts" module>
	/** Rows somebody asked to see whole, by their first card. The next message moves a row; it stays whole. */
	const whole = new Set<string>();
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import { _, currentLocale } from '$lib/i18n';
	import { navigateToRef } from '$lib/navigateToRef';
	import { playOnce } from '$lib/playOnce';
	import { cardTime, frontCard, workerOf, type ProjectCard, type ProjectCardsState } from '$lib/projectCards';
	import { serverMembers, users, type User } from '$lib/socket';
	import { inkFor } from '$lib/theme/identity';
	import { localDayKey } from './streamMarks';

	let { cards, state: live }: { cards: ProjectCard[]; state: ProjectCardsState } = $props();

	/** Far more than fit; only keeps a very old project from drawing hundreds at once. */
	const LIMIT = 40;
	let all = $state(untrack(() => whole.has(cards[0]?.taskId)));
	const hidden = $derived(all ? 0 : Math.max(0, cards.length - LIMIT));
	const shown = $derived(hidden ? cards.slice(hidden) : cards);
	const last = $derived(cards[cards.length - 1]);

	/** The card a person brought forward; otherwise the one something happened to last. */
	let picked = $state<string | null>(null);
	const front = $derived(shown.find((card) => card.taskId === picked) ?? frontCard(shown, live.latest));
	const frontAt = $derived(shown.indexOf(front));

	const people = $derived(new Map(live.people.map((person) => [person.id, person])));
	function nameOf(id: number): string {
		const person = people.get(id);
		return person ? `${person.name}${person.isBot ? $_('spb.bot_suffix') : ''}` : $_('project_schedule.member_id', { values: { id } });
	}
	function colorOf(id: number): string | null {
		const same = (user: User) => Number(user.dbUserId) === id;
		return ($serverMembers as User[]).find(same)?.color ?? ($users as User[]).find(same)?.color ?? null;
	}
	const makers = $derived([...new Set(cards.map((card) => card.createdByUserId))]);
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
	function when(card: ProjectCard): string {
		const at = cardTime(card);
		const today = localDayKey(at) === localDayKey(Date.now());
		return new Intl.DateTimeFormat($currentLocale || undefined, {
			hour: 'numeric', minute: '2-digit', ...(today ? {} : { day: 'numeric', month: 'short' })
		}).format(at);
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

	let hovering = $state(false);
	let wasFront = false;
	function press(card: ProjectCard) {
		wasFront = card === front;
	}
	function activate(event: MouseEvent, card: ProjectCard) {
		// A finger on a covered card first brings it out, so its title can be read.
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

<section class="stream-cards" class:still={$accessibilityReducedMotion} aria-label={$_(cards.length === 1 ? 'spb.name_added_one' : 'spb.name_added_many', { values: { name: makers.map(nameOf).join(', '), n: cards.length } })}>
	<p class="head">
		<time datetime={new Date(cardTime(last)).toISOString()}>{when(last)}</time>
		<span>{#each makers as maker, index (maker)}{index ? ', ' : ''}<strong style={$inkFor(colorOf(maker))}>{nameOf(maker)}</strong>{/each}
		{$_(cards.length === 1 ? 'spb.added_one' : 'spb.added_many', { values: { n: cards.length } })}</span>
	</p>
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<ul class="row" bind:this={row} onkeydown={keydown}
		onpointerleave={() => { hovering = false; picked = null; }}
		onfocusout={(event) => { if (!hovering && !event.currentTarget.contains(event.relatedTarget as Node | null)) picked = null; }}>
		{#if hidden}
			<li class="rest"><button type="button" aria-label={$_(hidden === 1 ? 'spb.earlier_card' : 'spb.earlier_cards', { values: { n: hidden } })} onclick={() => { all = true; whole.add(cards[0].taskId); }}>+{hidden}</button></li>
		{/if}
		{#each shown as card, index (card.taskId)}
			{@const worker = workerOf(card)}
			<li class:front={card === front} class:after={index > frontAt}
				style:z-index={index > frontAt ? shown.length - index : index + 1 + (card === front ? shown.length : 0)}
				use:playOnce={{ name: 'land', id: card.taskId, due: live.landed.has(card.taskId) }} style:--delay={delay(card.taskId)}>
				<button type="button" class="card" data-card={card.taskId} data-status={card.status} tabindex={card === front ? 0 : -1}
					aria-label={describe(card)} title={card === front ? undefined : card.title}
					onpointerenter={(event) => { if (event.pointerType !== 'touch') { hovering = true; picked = card.taskId; } }}
					onpointerdown={() => press(card)} onclick={(event) => activate(event, card)}>
					<span class="title">{card.title}</span>
					<span class="foot">
						{#if worker}
							{#key worker}
								<span class="stamp" use:playOnce={{ name: 'press', id: `${card.taskId}:${worker}:${card.updatedAtMicros}`, due: live.stamped.has(card.taskId) }} style={$inkFor(colorOf(worker))}>
									<span class="disc">{(nameOf(worker).trim().charAt(0) || '?').toUpperCase()}</span>
									<span class="who">{claimed(worker)}</span>
								</span>
							{/key}
						{:else}
							<span class="lane"><span class="dot"></span><span class="word">{column(card)}</span></span>
						{/if}
					</span>
				</button>
			</li>
		{/each}
	</ul>
</section>

<style>
	.stream-cards { position:relative; box-sizing:border-box; flex:none; max-width:var(--stream-page); margin:18px 0 0; padding-left:var(--stream-text-x); }
	.head { margin:0; font:var(--w-t-ui); color:var(--w-mute); overflow-wrap:anywhere; }
	.head strong { font-weight:600; color:var(--ink, var(--w-text)); }
	/* In the messages' own time column. */
	.head time {
		position:absolute; left:0; width:var(--stream-time); text-align:end; white-space:nowrap;
		font:var(--w-t-micro); line-height:inherit; font-variant-numeric:tabular-nums; color:var(--w-faint);
	}
	/* Scrolling sideways also cuts off above, so the row reaches up over the line for a card to fall through. */
	.row {
		position:relative; display:flex; margin:-34px -8px 0 0; padding:42px 8px 6px 0; list-style:none;
		overflow-x:auto; overflow-y:hidden; overscroll-behavior-x:contain; scrollbar-width:none; pointer-events:none;
	}
	.row::-webkit-scrollbar { display:none; }
	li { container:held / inline-size; position:relative; flex:1 1 0; min-width:44px; max-width:132px; height:calc(80px * var(--w-fs)); }
	li.front { flex:0 0 min(240px, 74%); max-width:none; }
	.rest { flex:0 0 44px; }
	.card, .rest button {
		position:absolute; inset:6px -18px 0 0; box-sizing:border-box; min-width:0; min-height:0; margin:0; padding:8px 24px 8px 10px;
		display:flex; flex-direction:column; justify-content:space-between; gap:4px; text-align:start; cursor:pointer; pointer-events:auto;
		border:var(--w-bw) solid var(--w-line-strong); border-radius:var(--radius-md); background:var(--w-lift);
		box-shadow:var(--w-shadow-1); color:var(--w-mute); overflow:hidden; touch-action:pan-x pan-y;
	}
	.rest button { justify-content:center; font:var(--w-t-mono); }
	/* Brought out from the middle: the newer ones slide under it from the other side. */
	.after .card { inset:6px 0 0 -18px; padding-inline:26px 8px; }
	.front .card { inset:0; padding:10px 12px; background:var(--w-raise); border-color:var(--w-accent); color:var(--w-text); }
	.card:focus-visible, .rest button:focus-visible { outline:2px solid var(--w-accent); outline-offset:-2px; }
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
		.card { padding-inline-end:20px; }
		.title { text-overflow:clip; }
		.word { display:none; }
	}
	@container stream (max-width: 559.98px) {
		.stream-cards { max-width:none; }
		.head time { position:static; margin-inline-end:4px; }
	}

	@media (prefers-reduced-motion: no-preference) {
		.stream-cards:not(.still) li:global([data-play='land']) { animation:card-land 260ms var(--delay) backwards; }
		.stream-cards:not(.still) .stamp:global([data-play='press']) { animation:stamp-press 240ms backwards; }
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
