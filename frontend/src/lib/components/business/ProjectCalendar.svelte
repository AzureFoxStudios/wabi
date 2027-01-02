<script lang="ts">
	/**
	 * A project's Calendar (design contract §8.6): its shared cards on the day they are due, by month or
	 * by week, or as a list with the cards that have no date yet. It reads the same cards as the board and
	 * keeps nothing of its own; My Planner's private entries never come here.
	 *
	 * The grid, its keyboard moves and "+N more" are My Planner's (plannerCalendar.ts, calendarFit.ts,
	 * calendar-view-part1.css, which is why the root carries `.planner`). A press on a card opens it over
	 * the calendar, + on a day makes a card for that day, and a card dragged to another day gets that date,
	 * with Undo. Below a 720px stage the month is small, with a mark for each card, and the day picked in
	 * it is listed underneath.
	 */
	import { onMount, tick } from 'svelte';
	import { _, dateLocale } from '$lib/i18n';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { toast } from '$lib/toast';
	import { AGENDA_BELOW, dayKey, dueDay, isGridKey, monthWeeks, moveDay, sameDay } from '$lib/business/plannerCalendar';
	import { CALENDAR_SPANS, calendarCards, cardMark, cardsByDay, dayField, isLate, noonOf, weekOf, type CalendarSpan } from '$lib/business/projectCalendar';
	import { changeCard, fetchCards } from '$lib/business/projectCardApi';
	import { fetchMembers, WorkflowError } from '$lib/business/projectWorkflow';
	import type { ListedCard, ProjectCard, ProjectMember } from '$lib/business/sharedCards';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import ProjectCardEditor from './ProjectCardEditor.svelte';
	import ProjectSchedule from './ProjectSchedule.svelte';
	import { fitDayLines } from './calendarFit';
	import { thing } from '$lib/context-menu/thing';
	import type { Thing } from '$lib/context-menu/openThing';
	import { cardThing } from '$lib/business/plannerThings';

	let { channelId }: { channelId: string } = $props();

	const SPAN_KEY = 'wabi:projectCalendarSpan';
	const MARKS = { done: 'var(--w-line-strong)', danger: 'var(--w-danger)', warn: 'var(--w-warn)', quiet: 'var(--w-mute)' };
	const STATUS: Record<string, string> = { ideas: $_('project_schedule.idea'), todo: $_('project_schedule.to_do'), in_progress: $_('project_schedule.in_progress'), done: $_('project_schedule.done') };
	const uid = $props.id();
	const titleId = `project-cal-title-${uid}`;

	let all = $state.raw<ListedCard[]>([]);
	let members = $state.raw<ProjectMember[]>([]);
	let loading = $state(true);
	let read = $state(false);
	let error = $state('');
	let now = $state(Date.now());
	let width = $state(0);
	let span = $state<CalendarSpan>(keptSpan());
	/** The day that takes the focus; the month or week on screen is the one that holds it. */
	let active = $state(new Date());
	/** The day whose cards are open in a dialog. */
	let dayOpen = $state<Date | null>(null);
	/** The card that is open: `taskId` null is a new one. */
	let editing = $state<{ taskId: string | null; dueDate: string } | null>(null);
	let dragged = $state<ListedCard | null>(null);
	let dragOver = $state('');
	let saving = $state(false);
	let gridEl = $state<HTMLElement>();
	let watch: RoomWatch | undefined;
	let epoch = 0;

	function keptSpan(): CalendarSpan {
		try { return CALENDAR_SPANS.find((value) => value === localStorage.getItem(SPAN_KEY)) ?? 'month'; } catch { return 'month'; }
	}
	function setSpan(next: CalendarSpan): void {
		span = next;
		try { localStorage.setItem(SPAN_KEY, next); } catch { /* The choice holds for this visit. */ }
	}

	/** `quiet` is a look nobody asked for: when it fails, what is on screen stays. */
	async function load(quiet = false): Promise<void> {
		const mine = ++epoch;
		if (!quiet) loading = true;
		try {
			const [cards, people] = await Promise.all([fetchCards(channelId), fetchMembers(channelId).catch(() => members)]);
			if (mine !== epoch) return;
			all = cards;
			members = people;
			read = true;
			error = '';
		} catch (cause) {
			if (mine !== epoch) return;
			const status = cause instanceof WorkflowError ? cause.status : 0;
			const refused = [401, 403, 404].includes(status);
			if (quiet && read && !refused) return;
			all = [];
			read = false;
			error = refused ? $_('project_schedule.access_removed') : $_('project_calendar.load_failed');
		} finally {
			if (mine === epoch) loading = false;
		}
	}
	onMount(() => {
		void load();
		// Not while a card is open, dragged or being saved: the look waits until that is done.
		watch = watchRoom({ kind: 'tasks', channelId: () => channelId, busy: () => saving || editing !== null || dragged !== null, look: () => load(true) });
		const clock = setInterval(() => (now = Date.now()), 60_000);
		return () => { epoch++; watch?.stop(); clearInterval(clock); };
	});
	$effect(() => { if (!saving && !editing && !dragged) watch?.settled(); });

	const cards = $derived(calendarCards(all));
	const byDay = $derived(cardsByDay(cards));
	const late = $derived(cards.filter((card) => isLate(card, now)).length);
	const undated = $derived(cards.filter((card) => card.dueDateMillis == null && card.status !== 'done').length);
	const today = $derived(new Date(now));
	const activeKey = $derived(dayKey(active));
	const weeks = $derived(span === 'week' ? [weekOf(active)] : monthWeeks(active));
	const narrow = $derived(width > 0 && width < AGENDA_BELOW);
	const on = (day: Date) => byDay.get(dayKey(day)) ?? [];

	/** Lines behind each day's "+N more", as measured by fitDayLines. */
	let hiddenByDay = $state.raw<Record<string, number>>({});
	function onFit(key: string, hidden: number): void {
		if ((hiddenByDay[key] ?? 0) !== hidden) hiddenByDay = { ...hiddenByDay, [key]: hidden };
	}

	// ── words ──
	const words = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat($dateLocale, options);
	const fullDate = $derived(words({ weekday: 'long', day: 'numeric', month: 'long' }));
	const shortDate = $derived(words({ weekday: 'short', day: 'numeric', month: 'short' }));
	const dayMonth = $derived(words({ day: 'numeric', month: 'long' }));
	const monthName = $derived(words({ month: 'long', year: 'numeric' }));
	const weekName = $derived(words({ day: 'numeric', month: 'short', year: 'numeric' }));
	const weekdayShort = $derived(words({ weekday: 'short' })), weekdayLong = $derived(words({ weekday: 'long' }));
	const title = $derived(span === 'list' ? $_('project_calendar.all_cards') : span === 'week' ? weekName.formatRange(weeks[0][0], weeks[0][6]) : monthName.format(active));
	const spans = CALENDAR_SPANS.map((value) => ({ value, label: $_(`project_calendar.${value}`) }));

	function who(id: number | null): string {
		return id == null ? '' : members.find((member) => member.id === id)?.name ?? $_('project_schedule.member_id', { values: { id } });
	}
	/** "Overdue · Ana", "In progress · Kai": what the mark's colour says, in words. */
	function details(card: ListedCard): string {
		const urgent = card.status !== 'done' && (card.priority === 'urgent' || card.priority === 'high') ? $_(`kan.pri_${card.priority}`) : '';
		return [isLate(card, now) ? $_('kan.f_overdue') : STATUS[card.status] ?? card.status, urgent, who(card.assigneeUserId)].filter(Boolean).join(' · ');
	}
	function cellLabel(day: Date, count: number): string {
		const date = sameDay(day, today) ? `${$_('messages.day_today')}, ${fullDate.format(day)}` : fullDate.format(day);
		return count ? `${date}, ${count === 1 ? $_('project_calendar.cards_one') : $_('project_calendar.cards_many', { values: { n: count } })}` : date;
	}

	// ── moves ──
	function step(by: 1 | -1): void {
		active = span === 'week' ? moveDay(active, by === 1 ? 'ArrowDown' : 'ArrowUp') : moveDay(active, by === 1 ? 'PageDown' : 'PageUp');
	}
	async function focusDay(day: Date): Promise<void> {
		active = day;
		await tick();
		gridEl?.querySelector<HTMLElement>(`[data-day="${dayKey(day)}"]`)?.focus();
	}
	/** Keys on a day itself, not on the controls inside it. */
	function onDayKey(event: KeyboardEvent, day: Date): void {
		if (event.target !== event.currentTarget) return;
		if (isGridKey(event.key)) {
			event.preventDefault();
			void focusDay(moveDay(day, event.key));
		} else if (!narrow && (event.key === 'Enter' || event.key === ' ')) {
			event.preventDefault();
			dayOpen = day;
		}
	}
	function onCellClick(event: MouseEvent, day: Date): void {
		if (!(event.target as Element | null)?.closest('button')) dayOpen = day;
	}

	const dayThing = (day: Date): Thing => ({
		kind: 'day',
		title: fullDate.format(day),
		actions: () => ({
			open: { label: $_('thing_menu.open_day'), run: () => { dayOpen = day; } },
			own: [{ id: 'add', label: $_('spb.new_card'), icon: 'plus', onSelect: () => newCard(day) }]
		})
	});

	// ── cards ──
	function openCard(card: ListedCard): void {
		dayOpen = null;
		editing = { taskId: card.taskId, dueDate: '' };
	}
	function newCard(day: Date | null): void {
		dayOpen = null;
		editing = { taskId: null, dueDate: day ? dayField(day) : '' };
	}
	function put(saved: ProjectCard): void {
		epoch++; // A read that began before this save must not bring the old card back.
		loading = false;
		all = all.some((card) => card.taskId === saved.taskId) ? all.map((card) => (card.taskId === saved.taskId ? saved : card)) : [...all, saved];
	}
	async function setDate(card: ListedCard, dueDateMillis: number | null): Promise<ProjectCard | null> {
		saving = true;
		try {
			const saved = await changeCard(card, { dueDateMillis });
			put(saved);
			return saved;
		} catch (cause) {
			const conflict = cause instanceof WorkflowError && cause.status === 409;
			toast(conflict ? $_('project_calendar.move_conflict', { values: { title: card.title } }) : $_('project_calendar.move_failed', { values: { title: card.title } }), { tone: 'error' });
			if (conflict) void load(true);
			return null;
		} finally {
			saving = false;
		}
	}
	async function drop(day: Date): Promise<void> {
		const card = dragged;
		dragged = null;
		dragOver = '';
		if (!card || saving || (card.dueDateMillis != null && sameDay(dueDay(card.dueDateMillis), day))) return;
		const before = card.dueDateMillis;
		const saved = await setDate(card, noonOf(day));
		if (saved) toast($_('project_calendar.moved', { values: { title: card.title, date: shortDate.format(day) } }), {
			action: $_('project_detail.undo'),
			// The card as it is by then: somebody may have changed something else on it meanwhile. Or its day: that one stays.
			onAction: () => {
				const now = all.find((item) => item.taskId === card.taskId) ?? saved;
				if (now.dueDateMillis === saved.dueDateMillis) void setDate(now, before);
				else toast($_('project_calendar.move_conflict', { values: { title: card.title } }), { tone: 'error' });
			}
		});
	}
</script>

{#snippet pill(card: ListedCard, full: boolean, reachable: boolean)}
	{@const mark = cardMark(card, now)}
	<button
		type="button"
		class="cal-pill"
		use:thing={cardThing(card, { open: () => openCard(card) })}
		class:is-done={mark === 'done'}
		class:is-dragged={dragged?.taskId === card.taskId}
		style:--pill={MARKS[mark]}
		tabindex={reachable ? 0 : -1}
		title={full ? undefined : `${card.title}\n${details(card)}`}
		aria-label={$_('project_calendar.card_aria', { values: { title: card.title, details: details(card) } })}
		draggable="true"
		ondragstart={(event) => { event.dataTransfer?.setData('text/plain', card.title); dragged = card; }}
		ondragend={() => { dragged = null; dragOver = ''; }}
		onclick={() => openCard(card)}
	>
		{#if mark === 'done'}<Icon name="check" size={12} class="pcal-check" />{:else}<span class="cal-pill__dot" aria-hidden="true"></span>{/if}
		<span class="cal-pill__text"><span class="cal-pill__title">{card.title}</span>{#if full}<span class="pcal-details">{details(card)}</span>{/if}</span>
	</button>
{/snippet}

{#snippet addOn(day: Date, reachable: boolean, small: boolean)}
	<Tooltip text={$_('project_calendar.new_on', { values: { date: dayMonth.format(day) } })}>
		<button type="button" class={['w-ibtn w-ibtn--sm', small && 'cal-add']} tabindex={reachable ? 0 : -1} aria-label={$_('project_calendar.new_on', { values: { date: dayMonth.format(day) } })} onclick={() => newCard(day)}><Icon name="plus" size={small ? 14 : 16} /></button>
	</Tooltip>
{/snippet}

{#snippet dayList(day: Date)}
	<section class="cal-agenda__day" aria-label={fullDate.format(day)} use:thing={dayThing(day)}>
		<div class="cal-agenda__head">
			<h3 class="cal-agenda__date">{#if sameDay(day, today)}<strong>{$_('messages.day_today')}</strong>{' · '}{/if}{fullDate.format(day)}</h3>
			{@render addOn(day, true, false)}
		</div>
		{#if on(day).length}
			<ul class="cal-agenda__list">{#each on(day) as card (card.taskId)}<li class="cal-agenda__row">{@render pill(card, true, true)}</li>{/each}</ul>
		{:else}<p class="cal-agenda__none">{$_('project_calendar.day_empty')}</p>{/if}
	</section>
{/snippet}

<section class="planner pcal" aria-label={$_('project_calendar.aria')}>
	<LoadLine active={loading} label={$_('project_calendar.loading')} class="pcal-load" />
	<div class="pcal-page">
		<div class="cal" bind:clientWidth={width}>
			<header class="cal-head">
				{#if span !== 'list'}
					{@const week = span === 'week'}
					<div class="cal-steps">
						<Tooltip text={week ? $_('project_calendar.prev_week') : $_('cal.prev_month')}><button type="button" class="w-ibtn" aria-label={week ? $_('project_calendar.prev_week') : $_('cal.prev_month')} onclick={() => step(-1)}><Icon name="chevLeft" /></button></Tooltip>
						<Tooltip text={week ? $_('project_calendar.next_week') : $_('cal.next_month')}><button type="button" class="w-ibtn" aria-label={week ? $_('project_calendar.next_week') : $_('cal.next_month')} onclick={() => step(1)}><Icon name="chevRight" /></button></Tooltip>
					</div>
				{/if}
				<h2 class="cal-title" id={titleId} aria-live="polite">{title}</h2>
				{#if span !== 'list'}<button type="button" class="w-btn w-btn--sm" onclick={() => (active = new Date())}>{$_('messages.day_today')}</button>{/if}
				{#if span !== 'list' && (late || undated)}
					<!-- What the days on screen do not show; each opens the list. -->
					<div class="cal-sum">
						{#if late}<button type="button" class="cal-sum__item cal-sum__item--danger" onclick={() => setSpan('list')}><b>{late}</b> {$_('kan.overdue_lc')}</button>{/if}
						{#if late && undated}<span class="cal-sum__sep" aria-hidden="true">·</span>{/if}
						{#if undated}<button type="button" class="cal-sum__item" onclick={() => setSpan('list')}><b>{undated}</b> {$_('project_calendar.without_date')}</button>{/if}
					</div>
				{/if}
				<div class="cal-head__end">
					<Segmented label={$_('project_calendar.show')} options={spans} value={span} onchange={setSpan} />
					<button type="button" class="w-btn w-btn--sm w-btn--primary pcal-new" onclick={() => newCard(span === 'list' ? null : active)}><Icon name="plus" size={16} />{$_('spb.new_card')}</button>
				</div>
			</header>

			{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} />
			{:else if span === 'list'}
				{#if read}<ProjectSchedule {cards} {now} {who} onOpen={openCard} />{/if}
			{:else}
				{#if read && !byDay.size}<p class="pcal-hint">{$_('project_calendar.none_dated')}</p>{/if}
				{#if narrow && span === 'month'}
					<!-- A press picks the day; what is on it stands underneath. -->
					<div class="pcal-mini" role="group" aria-labelledby={titleId} bind:this={gridEl}>
						{#each weeks[0] as day}<span class="pcal-mini__weekday" aria-hidden="true">{weekdayShort.format(day)}</span>{/each}
						{#each weeks.flat() as day (dayKey(day))}
							{@const key = dayKey(day)}
							<button
								type="button"
								class="pcal-mini__day"
								class:is-today={sameDay(day, today)}
								class:is-out={day.getMonth() !== active.getMonth()}
								data-day={key}
								use:thing={dayThing(day)}
								tabindex={key === activeKey ? 0 : -1}
								aria-pressed={key === activeKey}
								aria-label={cellLabel(day, on(day).length)}
								onclick={() => (active = day)}
								onkeydown={(event) => onDayKey(event, day)}
							>
								<span class="cal-date">{day.getDate()}</span>
								<span class="pcal-mini__marks" aria-hidden="true">{#each on(day).slice(0, 3) as card (card.taskId)}<i style:background={MARKS[cardMark(card, now)]}></i>{/each}</span>
							</button>
						{/each}
					</div>
					<div class="cal-agenda">{@render dayList(active)}</div>
				{:else if narrow}
					<div class="cal-agenda">{#each weeks[0] as day (dayKey(day))}{@render dayList(day)}{/each}</div>
				{:else}
					<div class="cal-body">
						<div class="cal-grid" class:pcal-week={span === 'week'} role="grid" aria-labelledby={titleId} bind:this={gridEl}>
							<div class="cal-row cal-row--head" role="row">
								{#each weeks[0] as day}<div class="cal-weekday" role="columnheader" aria-label={weekdayLong.format(day)}>{weekdayShort.format(day)}</div>{/each}
							</div>
							{#each weeks as week (dayKey(week[0]))}
								<div class="cal-row" role="row">
									{#each week as day (dayKey(day))}
										{@const key = dayKey(day)}
										{@const rows = on(day)}
										{@const here = key === activeKey}
										{@const hidden = Math.min(rows.length, hiddenByDay[key] ?? 0)}
										<div
											class="cal-cell"
											class:is-today={sameDay(day, today)}
											class:is-out={span === 'month' && day.getMonth() !== active.getMonth()}
											class:is-over={dragOver === key}
											role="gridcell"
											tabindex={here ? 0 : -1}
											data-day={key}
											use:thing={dayThing(day)}
											aria-label={cellLabel(day, rows.length)}
											aria-current={sameDay(day, today) ? 'date' : undefined}
											onkeydown={(event) => onDayKey(event, day)}
											onclick={(event) => onCellClick(event, day)}
											ondragover={(event) => { if (dragged) { event.preventDefault(); dragOver = key; } }}
											ondrop={(event) => { if (dragged) { event.preventDefault(); void drop(day); } }}
										>
											<div class="cal-cell__head">
												<span class="cal-date" aria-hidden="true">{day.getDate()}</span>
												{#if hidden > 0}
													<Tooltip text={$_('cal.show_all', { values: { n: rows.length } })}><button type="button" class="cal-more" tabindex={here ? 0 : -1} aria-label={$_('cal.more_aria', { values: { hidden, total: rows.length, date: dayMonth.format(day) } })} onclick={() => (dayOpen = day)}><span>+{hidden}</span><span class="cal-more__word">{$_('cal.more')}</span></button></Tooltip>
												{/if}
												{@render addOn(day, here, true)}
											</div>
											{#if rows.length}
												<!-- Every line is here; fitDayLines hides what does not fit and counts it for "+N more". -->
												<ul class="cal-lines" use:fitDayLines={{ key, onfit: onFit }}>{#each rows as card (card.taskId)}<li data-fit-item>{@render pill(card, span === 'week', here)}</li>{/each}</ul>
											{/if}
										</div>
									{/each}
								</div>
							{/each}
						</div>
					</div>
				{/if}
			{/if}
		</div>
	</div>
</section>

{#if dayOpen}
	{@const day = dayOpen}
	<BaseModal isOpen onClose={() => (dayOpen = null)} size="sm" padded title={fullDate.format(day)} closeLabel={$_('common.close')}>
		<div class="planner pcal-day">
			{#if on(day).length}
				<ul class="cal-agenda__list">{#each on(day) as card (card.taskId)}<li class="cal-agenda__row">{@render pill(card, true, true)}</li>{/each}</ul>
			{:else}<p class="cal-agenda__none">{$_('project_calendar.day_empty')}</p>{/if}
			<button type="button" class="w-btn" onclick={() => newCard(day)}><Icon name="plus" size={16} />{$_('spb.new_card')}</button>
		</div>
	</BaseModal>
{/if}

{#if editing}
	<ProjectCardEditor {channelId} taskId={editing.taskId} dueDate={editing.dueDate} cards={all} {members} onsaved={put} onclose={() => (editing = null)} />
{/if}

<style>
	.pcal { position: relative; display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--w-bg); color: var(--w-text); font: var(--w-t-ui); }
	.pcal > :global(.pcal-load) { position: absolute; inset: 0 0 auto; }
	.pcal-page { flex: 1 1 auto; display: flex; flex-direction: column; min-height: 0; overflow: hidden auto; }
	.pcal-hint { margin: 0 0 10px; color: var(--w-mute); font: var(--w-t-small); }

	.cal-grid.pcal-week { grid-auto-rows: minmax(320px, 1fr); }
	.cal-cell { transition: background-color var(--w-dur-1) var(--w-ease); }
	.cal-cell.is-over { background: var(--w-accent-soft); }
	.cal-pill.is-dragged { opacity: 0.5; }
	.cal-pill.is-done { background: transparent; color: var(--w-mute); }
	.cal-pill.is-done .cal-pill__title { text-decoration: line-through; text-decoration-color: var(--w-line-strong); }
	.cal-pill :global(.pcal-check) { flex: none; width: 12px; height: 12px; margin: calc((16px * var(--w-fs) - 12px) / 2) -3px 0; }
	.pcal-details { display: block; color: var(--w-mute); font: var(--w-t-micro); }

	/* The small month: as wide as the phone, each day a 44px target with up to three marks. */
	.pcal-mini { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); margin-bottom: 16px; padding-bottom: 8px; border-bottom: var(--w-bw) solid var(--w-line); }
	.pcal-mini__weekday { padding: 4px 0 6px; overflow: hidden; color: var(--w-faint); font: var(--w-t-kicker); letter-spacing: 0.06em; text-align: center; text-transform: uppercase; }
	.pcal-mini__day { display: flex; flex-direction: column; align-items: center; gap: 3px; box-sizing: border-box; min-width: 0; height: 46px; margin: 0; padding: 6px 0 0; border: 0; border-radius: var(--radius-md); background: none; color: var(--w-text); cursor: pointer; }
	.pcal-mini__day .cal-date { justify-content: center; margin: 0; color: var(--w-text); }
	.pcal-mini__day.is-out .cal-date { color: var(--w-faint); font-weight: 400; }
	.pcal-mini__day[aria-pressed='true'] { background: var(--w-raise); }
	.pcal-mini__day.is-today .cal-date { background: var(--w-accent); color: var(--w-on-accent); }
	.pcal-mini__day:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.pcal-mini__marks { display: flex; gap: 3px; height: 5px; }
	.pcal-mini__marks i { width: 5px; height: 5px; border-radius: var(--w-pill); }

	.pcal-day { display: block; height: auto; background: none; }
	.pcal-day .cal-agenda__list { margin: 0 0 12px; }
	.pcal-day .cal-agenda__none { margin: 0 0 16px; }

	/* On a phone the picked day has its own +. The title and the choice of view take a line each. */
	@media (max-width: 599px) {
		.pcal-new { display: none; }
		.cal-head__end { flex: 1 0 100%; margin: 0; }
		.cal-head__end :global(.w-seg) { flex: 1; }
	}
</style>
