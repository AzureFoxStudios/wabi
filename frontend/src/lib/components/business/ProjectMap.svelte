<script lang="ts">
	import { boardNext, isQueued } from '$lib/business/boardNext';
	import { isLate } from '$lib/business/projectCalendar';
	import type { ProjectCard } from '$lib/business/sharedCards';
	import { _, dateLocale } from '$lib/i18n';
	/**
	 * The project at a glance: where the work is (the pipeline), what to pick up next, what needs a person,
	 * and what moved lately. Everything is derived from the shared cards (status, priority, due date, updated time);
	 * nothing here is stored separately, so it is always as true as the board.
	 */
	type MapTask = {
		taskId: string; title: string; status: ProjectCard['status']; priority: string;
		dueDateMillis: number | null; assigneeUserId: number | null; createdAtMicros: number; updatedAtMicros: number; isArchived: boolean;
		revision?: number; blockedReason?: string | null;
		decision?: { question: string; fallback: string; deadlineMillis: number | null } | null;
		stillWaitingOn?: string[];
	};
	let { tasks, history = [], me = null, nameOf, onOpen, now = Date.now() }: {
		tasks: MapTask[]; history?: MapTask[]; me?: number | null; nameOf: (id: number | undefined) => string; onOpen: (taskId: string) => void; now?: number;
	} = $props();

	const STAGES = $derived([
		{ id: 'ideas', label: $_('project_map.ideas') },
		{ id: 'todo', label: $_('project_map.to_do') },
		{ id: 'in_progress', label: $_('project_map.in_progress') },
		{ id: 'done', label: $_('project_map.done') }
	] as const);
	const LABEL: Record<string, string> = $derived({ ...Object.fromEntries(STAGES.map((stage) => [stage.id, stage.label])), scrapped: $_('project_schedule.set_aside') });
	const live = $derived(tasks.filter((task) => !task.isArchived && task.status !== 'scrapped'));
	const counts = $derived(Object.fromEntries(STAGES.map((stage) => [stage.id, live.filter((task) => task.status === stage.id).length])) as Record<string, number>);
	const total = $derived(live.length);
	// "You are here": the furthest stage that still has open work.
	const here = $derived(
		(['in_progress', 'todo', 'ideas'] as const).find((id) => counts[id] > 0) ?? (total ? 'done' : null)
	);

	// The line runs to the stage the work has reached.
	const reached = $derived(Math.max(0, STAGES.findIndex((stage) => stage.id === here)) / (STAGES.length - 1));

	const next = $derived(boardNext(live, me));
	const calls = $derived(
		live.filter((task) => task.status !== 'done' && task.decision)
			.sort((a, b) => (a.decision!.deadlineMillis ?? Infinity) - (b.decision!.deadlineMillis ?? Infinity)).slice(0, 3)
	);
	const attention = $derived(
		live.filter((task) => task.status !== 'done' && !task.decision && (task.blockedReason || isLate(task, now) || task.priority === 'urgent'))
			.sort((a, b) => (a.dueDateMillis ?? Infinity) - (b.dueDateMillis ?? Infinity)).slice(0, 4)
	);
	// What actually changed, read from consecutive saved revisions of each card (not just "last touched").
	type Change = { taskId: string; title: string; text: string; at: number };
	const changes = $derived.by((): Change[] => {
		const byTask = new Map<string, MapTask[]>();
		for (const row of history) byTask.set(row.taskId, [...(byTask.get(row.taskId) ?? []), row]);
		const out: Change[] = [];
		for (const rows of byTask.values()) {
			rows.sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0));
			rows.forEach((row, index) => {
				const prev = rows[index - 1];
				// A move and a claim in one save should occupy one row. Keep separate revisions.
				const change = { taskId: row.taskId, title: row.title, text: '', at: row.updatedAtMicros };
				const push = (text: string) => {
					if (!change.text) out.push(change);
					change.text += (change.text ? ' · ' : '') + text;
				};
				if (!prev) { push($_('project_map.added_to', { values: { status: LABEL[row.status] ?? row.status } })); return; }
				if (prev.status !== row.status) push(`${LABEL[prev.status] ?? prev.status} → ${LABEL[row.status] ?? row.status}`);
				if (!prev.blockedReason && row.blockedReason) push($_('project_map.blocked'));
				if (prev.blockedReason && !row.blockedReason) push($_('project_map.unblocked'));
				if (!prev.decision && row.decision) push($_('project_map.needs_decision'));
				if (prev.decision && !row.decision) push($_('project_map.decision_settled'));
				if (prev.assigneeUserId !== row.assigneeUserId && row.assigneeUserId != null) push($_('project_map.picked_up', { values: { name: nameOf(row.assigneeUserId) } }));
			});
		}
		return out.sort((a, b) => b.at - a.at).slice(0, 4);
	});
	const recent = $derived([...live].sort((a, b) => b.updatedAtMicros - a.updatedAtMicros).slice(0, 4));

	function when(micros: number): string {
		const date = new Date(micros / 1000);
		const sameDay = new Date(now).toDateString() === date.toDateString();
		return sameDay ? date.toLocaleTimeString($dateLocale, { hour: '2-digit', minute: '2-digit' }) : date.toLocaleDateString($dateLocale, { month: 'short', day: 'numeric' });
	}
	function due(millis: number): string {
		return new Date(millis).toLocaleDateString($dateLocale, { month: 'short', day: 'numeric' });
	}
</script>

{#if total > 0}
<section class="project-map" aria-label={$_('project_map.aria_label')}>
	<ol class="pipeline" style:--reached={reached}>
		{#each STAGES as stage (stage.id)}
			<li class="stage" class:here={here === stage.id} class:complete={stage.id === 'done' ? counts.done === total : false} aria-current={here === stage.id ? 'step' : undefined}>
				{#if here === stage.id}<span class="you-are-here">{$_('project_map.you_are_here')}</span>{/if}
				<span class="node" aria-hidden="true"></span>
				<span class="stage-label">{stage.label}</span>
				<span class="stage-count">{counts[stage.id]}</span>
			</li>
		{/each}
	</ol>
	<div class="map-columns">
		<section>
			<h3>{$_('project_map.next_step')}</h3>
			{#if next}
				<button type="button" class="map-lead" onclick={() => onOpen(next.taskId)}>{next.title}</button>
				<p class="meta">{LABEL[next.status]}{#if next.assigneeUserId != null}{' · '}{nameOf(next.assigneeUserId)}{/if}{#if next.dueDateMillis != null}{' · '}{$_('project_map.due', { values: { date: due(next.dueDateMillis) } })}{/if}</p>
			{:else}<p class="meta">{$_(live.some(isQueued) ? 'project_map.nothing_free' : 'project_map.nothing_queued')}</p>{/if}
		</section>
		{#if calls.length}
			<section>
				<h3><span class="w-dot w-dot--accent" aria-hidden="true"></span>{$_('project_map.needs_call')}</h3>
				{#each calls as task (task.taskId)}
					<button type="button" class="map-decision" onclick={() => onOpen(task.taskId)}>
						<strong>{task.decision!.question}</strong>
						<span class="meta">{task.title}{#if task.decision!.deadlineMillis != null}{' · '}{$_('project_map.answer_by', { values: { date: due(task.decision!.deadlineMillis) } })}{/if}</span>
						{#if task.decision!.fallback}<span class="meta">{$_('project_map.no_reply', { values: { fallback: task.decision!.fallback } })}</span>{/if}
					</button>
				{/each}
			</section>
		{/if}
		<section>
			<h3>{#if attention.length}<span class="w-dot w-dot--danger" aria-hidden="true"></span>{/if}{$_('project_map.needs_attention')}</h3>
			{#each attention as task (task.taskId)}
				<button type="button" class="map-row" onclick={() => onOpen(task.taskId)}><span>{task.title}{#if task.blockedReason}{' '}<em>{task.blockedReason}</em>{/if}</span><small>{task.blockedReason ? $_('project_map.blocked') : isLate(task, now) ? $_('project_map.overdue', { values: { date: due(task.dueDateMillis!) } }) : $_('project_map.urgent')}</small></button>
			{:else}<p class="meta">{$_('project_map.nothing_attention')}</p>{/each}
		</section>
		<section>
			<h3>{$_('project_map.changed_recently')}</h3>
			{#if changes.length}
				{#each changes as change, index (change.taskId + change.at + index)}
					<button type="button" class="map-row" title={`${change.title} · ${change.text}`} onclick={() => onOpen(change.taskId)}><span>{change.title} <em class="what">{change.text}</em></span><small>{when(change.at)}</small></button>
				{/each}
			{:else}
				{#each recent as task (task.taskId)}
					<button type="button" class="map-row" onclick={() => onOpen(task.taskId)}><span>{task.title} <em>→ {LABEL[task.status] ?? task.status}</em></span><small>{when(task.updatedAtMicros)}</small></button>
				{/each}
			{/if}
		</section>
	</div>
</section>
{/if}

<style>
	.project-map { container: map / inline-size; display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; padding: 4px var(--w-gutter) 20px; color: var(--w-text); }

	/* Where the work is: one line across the page, filled to the stage it has reached. */
	.pipeline { position: relative; display: grid; grid-template-columns: repeat(4, 1fr); margin: 0; padding: 18px 0 0; list-style: none; }
	.pipeline::before, .pipeline::after { content: ''; position: absolute; left: 12.5%; top: 23px; }
	.pipeline::before { right: 12.5%; height: 1px; background: var(--w-line-strong); }
	.pipeline::after { width: calc(75% * var(--reached, 0)); height: 1px; background: var(--w-sig); }
	.stage { position: relative; display: grid; justify-items: center; gap: 2px; text-align: center; }
	.node { z-index: 1; box-sizing: border-box; width: 11px; height: 11px; border: 1.5px solid var(--w-line-strong); border-radius: var(--w-avr); background: var(--w-bg); }
	.stage.here .node { border-color: var(--w-sig); background: var(--w-sig); }
	.stage.complete .node { border-color: var(--w-ok); background: var(--w-ok); }
	.you-are-here { position: absolute; top: -18px; color: var(--w-mute); font: var(--w-t-micro); white-space: nowrap; }
	.stage-label { margin-top: 6px; color: var(--w-mute); font: var(--w-t-small); }
	.stage.here .stage-label { color: var(--w-text); }
	.stage-count { color: var(--w-faint); font: var(--w-t-mono); font-variant-numeric: tabular-nums; }

	/* Columns set apart by a hairline, not boxes. */
	/* Each column draws its own leading hairline; the first one of every row is clipped away. */
	.map-columns { --col: calc(20px + var(--w-bw)); display: grid; grid-template-columns: repeat(auto-fit, minmax(14.5rem, 1fr)); gap: 20px 0; margin-inline: calc(-1 * var(--col)) -20px; padding-top: 16px; border-top: var(--w-bw) solid var(--w-line); clip-path: inset(0 20px 0 var(--col)); }
	.map-columns > section { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 2px; min-width: 0; padding-inline: 20px; border-inline-start: var(--w-bw) solid var(--w-line); }
	h3 { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; color: var(--w-faint); font: var(--w-t-kicker); letter-spacing: 0.12em; text-transform: uppercase; }
	.meta { margin: 0; color: var(--w-mute); font: var(--w-t-small); }

	:is(.map-lead, .map-row, .map-decision) { box-sizing: border-box; width: 100%; margin: 0; padding: 0; border: 0; background: none; color: var(--w-text); text-align: start; cursor: pointer; }
	.map-lead { font: var(--w-t-heading); overflow-wrap: anywhere; }
	.map-decision { display: grid; gap: 2px; padding: 6px 0; border-bottom: var(--w-bw) solid var(--w-line); }
	.map-decision strong { font: var(--w-t-heading); overflow-wrap: anywhere; }
	.map-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 5px 0; border-bottom: var(--w-bw) solid var(--w-line); font: var(--w-t-ui); }
	:is(.map-row, .map-decision):last-child { border-bottom: 0; }
	.map-row span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	/* The second line. What happened is the news, so that is never cut off. */
	.map-row em { display: block; overflow: hidden; color: var(--w-mute); font: var(--w-t-small); text-overflow: ellipsis; }
	.map-row .what { white-space: normal; overflow-wrap: anywhere; }
	.map-row small { flex: none; color: var(--w-faint); font: var(--w-t-micro); font-variant-numeric: tabular-nums; white-space: nowrap; }
	.map-lead:hover, .map-decision:hover strong, .map-row:hover > span { text-decoration: underline; text-decoration-color: var(--w-line-strong); text-underline-offset: 3px; }
	:is(.map-lead, .map-row, .map-decision):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; border-radius: var(--radius-sm); }

	@container stage (max-width: 599.98px) {
		.map-columns { grid-template-columns: minmax(0, 1fr); }
	}
	/* Room for three columns (3 × 14.5rem, less the bleed) but not four: the fourth takes the whole next row. */
	@container map (min-width: 41rem) and (max-width: 55.4rem) {
		.map-columns > section:nth-child(4):last-child { grid-column: 1 / -1; }
	}
</style>
