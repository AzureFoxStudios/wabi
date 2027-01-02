<!--
	Catch up: what waits for a person, what can start, what is stuck, and what moved since the last
	look. The server puts it together from the project's own cards, decisions, wiki and forum; no AI
	writes it. "In progress" is what the card says, never a claim that somebody is at work right now.
-->
<script lang="ts">
	import { activity, starts, preview, orderedQuestions, personalFirst } from '$lib/business/briefingView';
	import { onMount } from 'svelte';
	import { _, dateLocale } from '$lib/i18n';
	import { getStoredDbUserId } from '$lib/authSession';
	import { isGuestAccount } from '$lib/guestAccount';
	import { currentUser } from '$lib/presenceIdentity';
	import { setPendingNav } from '$lib/pendingNav';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { getServerUrl } from '$lib/serverUrl';
	import { fetchBriefing, fetchMembers, lastLook, SPANS, WorkflowError, type Briefing, type CardLine } from '$lib/business/projectWorkflow';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import DecisionForm from './DecisionForm.svelte';
	import { projectDrafts } from '$lib/business/projectDrafts.svelte';
	import DecisionRow from './DecisionRow.svelte';

	let { channelId, onOpenCard, onOpenDecisions, onOpenReviews }: { channelId: string; onOpenCard: (taskId: string) => void; onOpenDecisions: () => void; onOpenReviews: () => void } = $props();
	let data = $state<Briefing | null>(null);
	let names = $state<Record<number, string>>({});
	let loading = $state(true);
	let error = $state('');
	/** The card whose question is being answered here. */
	let answering = $state('');
	let looked = $state<number | null>(null);
	let span = $state<string>('week');
	let epoch = 0;
	let live: RoomWatch | undefined;

	const mayDecide = $derived(!!$currentUser && !isGuestAccount($currentUser));
	const nameOf = (id: number | null) => (id == null ? '' : names[id] ?? $_('project_schedule.member_id', { values: { id } }));
	const stage = (status: string) => $_(`project_map.${status === 'todo' ? 'to_do' : status}`);
	const people = (ids: number[]) => ids.map(nameOf).join(', ');
	function when(micros: number): string {
		const date = new Date(micros / 1000);
		return date.toDateString() === new Date().toDateString()
			? date.toLocaleTimeString($dateLocale, { hour: '2-digit', minute: '2-digit' })
			: date.toLocaleDateString($dateLocale, { month: 'short', day: 'numeric' });
	}
	const due = (millis: number) => new Date(millis).toLocaleDateString($dateLocale, { month: 'short', day: 'numeric' });
	const spans = $derived([
		...(looked == null ? [] : [{ value: 'look', label: $_('pflow.since_look', { values: { when: new Date(looked).toLocaleString($dateLocale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) } }) }]),
		{ value: 'day', label: $_('pflow.past_day') }, { value: 'days3', label: $_('pflow.past_3_days') },
		{ value: 'week', label: $_('pflow.past_week') }, { value: 'month', label: $_('pflow.past_month') }
	]);
	const since = () => (span === 'look' && looked != null ? looked : Date.now() - SPANS[span as keyof typeof SPANS]);

	let expanded = $state<Record<string, boolean>>({});
	let account = $state<number | null>(null);
	const feed = $derived(data ? activity(data) : { items: [], total: 0 });
	const visible = $derived(expanded.feed ? feed.items : preview(feed.items));
	const ready = $derived(data ? starts(data) : { items: [], total: 0 });
	const waiting = $derived(data ? data.questions.total + data.suggestions.total + data.reviews.total : 0);
	/** With nothing on one side, the other has the whole width. */
	const oneSide = $derived(!data || !(waiting || feed.total) || !(data.blocked.total || ready.total || data.inProgress.total));
	const mine = (card: CardLine) => account != null && card.assigneeUserId === account;
	const day = (at: number) => new Date(at / 1000).toLocaleDateString($dateLocale, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
	const clock = (at: number) => new Date(at / 1000).toLocaleTimeString($dateLocale, { hour: '2-digit', minute: '2-digit' });
	function jump(id: string) {
		const target = document.getElementById(id);
		target?.focus({ preventScroll: true });
		target?.scrollIntoView({ block: 'start' });
	}

	async function load(quiet = false): Promise<void> {
		const mine = ++epoch;
		if (!quiet) loading = true;
		try {
			const [next, members] = await Promise.all([fetchBriefing(channelId, since() * 1000), fetchMembers(channelId).catch(() => null)]);
			if (mine !== epoch) return;
			data = next;
			if (members) names = Object.fromEntries(members.map((member) => [member.id, member.name]));
			error = '';
		} catch (cause) {
			if (mine !== epoch) return;
			const refused = cause instanceof WorkflowError && [401, 403].includes(cause.status);
			if (quiet && data && !refused) return;
			data = null;
			error = refused ? $_('project_schedule.access_removed') : $_('pflow.load_failed');
		} finally { if (mine === epoch) loading = false; }
	}
	onMount(() => {
		const server = getServerUrl();
		account = getStoredDbUserId(server);
		looked = account == null ? null : lastLook(server, account, channelId, Date.now());
		if (looked != null) span = 'look';
		void load().then(() => {
			// What was begun here before is open again.
			const begun = projectDrafts.places(channelId);
			if (!answering && mayDecide) answering = data?.questions.items.find((card) => begun.includes(`decision:card:${card.taskId}`))?.taskId ?? '';
		});
		live = watchRoom({ kind: 'tasks', channelId: () => channelId, busy: () => !!answering, look: () => load(true) });
		return () => { epoch++; live?.stop(); };
	});
	function closeAnswer(): void { answering = ''; live?.settled(); }
</script>

{#snippet toggle(key: string, label: string, loaded: number, total: number, limit: number)}
	{#if loaded > limit || total > loaded}
		<div class="more">
			{#if loaded > limit}
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-expanded={!!expanded[key]}
					aria-label={label + ' · ' + $_(expanded[key] ? 'pflow.fold' : 'pflow.expand', { values: { n: loaded } })}
					onclick={() => expanded[key] = !expanded[key]}>
					{$_(expanded[key] ? 'pflow.fold' : 'pflow.expand', { values: { n: loaded } })}
					<Icon name={expanded[key] ? 'chevUp' : 'chevDown'} size={14} />
				</button>
			{/if}
			{#if total > loaded}<span class="meta">{$_('pflow.loaded', { values: { n: loaded, total } })}</span>{/if}
		</div>
	{/if}
{/snippet}

{#snippet cardRow(card: CardLine, note: string, yours = mine(card))}
	<button type="button" class="row" onclick={() => onOpenCard(card.taskId)}>
		<span class="name">{#if yours}<b class="mine">{$_('pflow.yours')}</b>{/if}{card.title}</span>
		{#if note}<span class="meta">{note}</span>{/if}
	</button>
{/snippet}

<section class="briefing" aria-label={$_('pflow.catch_up')}>
	<LoadLine active={loading} label={$_('pflow.loading')} class="briefing-load" />
	<header>
		<h2>{$_('pflow.catch_up')}</h2>
		<Select label={$_('pflow.since')} heading={$_('pflow.since')} options={spans} bind:value={span} onchange={() => { expanded.feed = false; void load(); }} />
		<Tooltip text={$_('network_health.refresh')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('network_health.refresh')} disabled={loading} onclick={() => void load()}><Icon name="refresh" /></button></Tooltip>
	</header>
	{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} />
	{:else if data}
		<div class="digest">
			{#if waiting || data.blocked.total || ready.total || feed.total}
			<nav aria-label={$_('pflow.catch_up')}>
				{#each [['catch-needs', 'pflow.needs_person', waiting], ['catch-blocked', 'pflow.blocked', data.blocked.total], ['catch-ready', 'pflow.ready', ready.total], ['catch-changed', 'pflow.changed', feed.total]] as [id, label, count]}
					{#if count}
					<button type="button" class:needs={id === 'catch-needs'} onclick={() => jump(String(id))}><strong>{count}</strong>{$_(String(label))}</button>
					{/if}
				{/each}
			</nav>
			{/if}

			<div class="columns" class:one={oneSide}>
				<div>
					{#if waiting}
					<section aria-labelledby="catch-needs">
						<h3 tabindex="-1" id="catch-needs">{$_('pflow.needs_person')}</h3>
						{#each orderedQuestions(data.questions.items).filter((card, i) => expanded.questions || i < 2 || answering === card.taskId) as card (card.taskId)}
							<div class="question">
								{#if answering === card.taskId}
									<DecisionForm {channelId} card={{ taskId: card.taskId, question: card.decision.question }} fallback={card.decision.fallback} onsaved={() => { closeAnswer(); void load(true); }} oncancel={closeAnswer} />
								{:else}
									<div>
										<p class="tag">
											{#if card.priority === 'urgent'}<b>{$_('project_map.urgent')}</b>{/if}
											{#if card.decision.deadlineMillis != null}
												{$_('project_map.answer_by', { values: { date: due(card.decision.deadlineMillis) } })}
											{:else}{$_('pflow.decisions')}{/if}
										</p>
										<strong>{card.decision.question}</strong>
										<p class="meta"><button type="button" class="link" onclick={() => onOpenCard(card.taskId)}>{card.title}</button>{#if card.decision.fallback}{' · '}{$_('project_map.no_reply', { values: { fallback: card.decision.fallback } })}{/if}</p>
									</div>
									{#if mayDecide}<button type="button" class="w-btn w-btn--sm answer" aria-label={$_('pflow.answer_aria', { values: { question: card.decision.question } })} onclick={() => (answering = card.taskId)}>{$_('pflow.answer_it')}</button>{/if}
								{/if}
							</div>
						{/each}
						{@render toggle('questions', $_('pflow.decisions'), data.questions.items.length, data.questions.total, 2)}
						{#if data.reviews.total}
							<button type="button" class="jump" onclick={onOpenReviews}>{$_('pflow.reviews')} · {data.reviews.total}<Icon name="arrowRight" size={14} /></button>
							{#each data.reviews.items.slice(0, expanded.reviews ? undefined : 2) as row (row.reviewId)}
								<button type="button" class="row review" onclick={onOpenReviews}>
									<span class="name">{row.title}</span>
									<span class="meta">{row.askedByAi ? $_('pflow.name_ai', { values: { name: nameOf(row.askedByUserId) } }) : nameOf(row.askedByUserId)} · {when(row.updatedAtMicros)}</span>
								</button>
							{/each}
							{@render toggle('reviews', $_('pflow.reviews'), data.reviews.items.length, data.reviews.total, 2)}
						{/if}
						{#if data.suggestions.total}
							<button type="button" class="jump" onclick={onOpenDecisions}>{$_('pflow.state_suggested')} · {data.suggestions.total}<Icon name="arrowRight" size={14} /></button>
							{#each data.suggestions.items.slice(0, expanded.suggestions ? undefined : 1) as row (row.decisionId)}
								<DecisionRow {channelId} {row} {nameOf} {mayDecide} cardTitle={row.taskId ? $_('pflow.open_card') : null} {onOpenCard} onchanged={() => void load(true)} />
							{/each}
							{@render toggle('suggestions', $_('pflow.state_suggested'), data.suggestions.items.length, data.suggestions.total, 1)}
						{/if}
					</section>
					{/if}

					<section aria-labelledby="catch-changed">
						<h3 tabindex="-1" id="catch-changed">{$_('pflow.changed')}</h3>
						{#each visible as event, i}
							{#if !i || day(event.at) !== day(visible[i-1].at)}<h4>{day(event.at)}</h4>{/if}
							<div class="event">
								<time datetime={new Date(event.at / 1000).toISOString()}>{clock(event.at)}</time>
								{#if event.kind === 'card'}
									{@const card = event.row}
									<button type="button" class="row" onclick={() => onOpenCard(card.taskId)}><span class="name">{card.title}</span><span class="meta">{[card.news.map((news) => $_(`pflow.news_${news}`)).join(', '), people(card.byUserIds)].filter(Boolean).join(' · ')}</span></button>
								{:else if event.kind === 'review'}
									<button type="button" class="row" onclick={onOpenReviews}><span class="name">{event.row.title}</span><span class="meta">{$_('pflow.reviews')} · {event.row.wentInWith ? $_('pflow.rv_went_in', { values: { with: event.row.wentInWith } }) : $_(`pflow.rv_state_${event.row.state}`)}</span></button>
								{:else if event.kind === 'page'}
									{@const page = event.row}
									<button type="button" class="row" onclick={() => setPendingNav({ kind: 'wiki_page', channelId, pageId: page.pageId })}><span class="name">{page.title}</span><span class="meta">{$_(page.isNew ? 'pflow.page_new' : 'pflow.page_changed')}</span></button>
								{:else if event.kind === 'thread'}
									{@const thread = event.row}
									<button type="button" class="row" onclick={() => setPendingNav({ kind: 'forum_post', channelId, postId: thread.threadId })}><span class="name">{thread.title}</span><span class="meta">{thread.isNew ? $_('pflow.thread_new') : $_('pflow.thread_posts', { values: { n: thread.newPosts } })}</span></button>
								{:else}
									<button type="button" class="row" onclick={onOpenDecisions}><span class="name">{event.row.question}</span><span class="meta">{$_('pflow.decided')} · {$_(`pflow.state_${event.row.state}`)}: {event.row.answer}</span></button>
								{/if}
							</div>
						{:else}<p class="meta">{$_('pflow.nothing_changed')}</p>{/each}
						{@render toggle('feed', $_('pflow.changed'), feed.items.length, feed.total, 5)}
					</section>
				</div>

				<div>
					{#if data.blocked.total}
					<section aria-labelledby="catch-blocked">
						<h3 tabindex="-1" id="catch-blocked">{$_('pflow.blocked')}<small aria-hidden="true">{data.blocked.total}</small></h3>
						{#each personalFirst(data.blocked.items, (item) => mine(item)).slice(0, expanded.blocked ? undefined : 2) as card (card.taskId)}
							<div class="stuck">
								{@render cardRow(card, card.blockedReason ?? '')}
								{#each card.waitsOn as other (other.taskId)}
								<button type="button" class="link unlock" onclick={() => onOpenCard(other.taskId)}><Icon name="arrowRight" size={12} />{$_('pflow.first', { values: { title: other.title } })} <span class="meta">{stage(other.status)}{#if other.assigneeUserId != null}{' · '}{nameOf(other.assigneeUserId)}{/if}</span></button>
							{/each}
							</div>
						{/each}
						{@render toggle('blocked', $_('pflow.blocked'), data.blocked.items.length, data.blocked.total, 2)}
					</section>
					{/if}
					{#if ready.total}
					<section aria-labelledby="catch-ready">
						<h3 tabindex="-1" id="catch-ready">{$_('pflow.ready')}<small aria-hidden="true">{ready.total}</small></h3>
						{#each ready.items.slice(0, expanded.ready ? undefined : 3) as card (card.taskId)}
							{@render cardRow(card, [card.priority === 'urgent' ? $_('project_map.urgent') : '', card.dueDateMillis != null ? $_('project_map.due', { values: { date: due(card.dueDateMillis) } }) : '', card.waitedForBy.length ? $_('pflow.unlocks', { values: { n: card.waitedForBy.length } }) : ''].filter(Boolean).join(' · '), card.yours)}
						{/each}
						{@render toggle('ready', $_('pflow.ready'), ready.items.length, ready.total, 3)}
					</section>
					{/if}
					{#if data.inProgress.total}
					<!-- What you have started yourself is in sight at once. After that it stays the way a person leaves it. -->
					<details open={expanded.doing ?? data.inProgress.items.some(mine)} ontoggle={(event) => { expanded.doing = event.currentTarget.open; }}>
						<summary>{$_('project_map.in_progress')} · {data.inProgress.total}</summary>
						{#each personalFirst(data.inProgress.items, mine) as card (card.taskId)}
							{@render cardRow(card, `${card.assigneeUserId == null ? $_('kan.opt_unassigned') : nameOf(card.assigneeUserId)} · ${$_('pflow.card_changed_at', { values: { when: when(card.updatedAtMicros) } })}`)}
						{/each}
						{@render toggle('doing', '', data.inProgress.items.length, data.inProgress.total, Infinity)}
					</details>
					{/if}
				</div>
			</div>
		</div>
	{/if}
</section>

<style>
	.briefing { position: relative; container: briefing / inline-size; min-width: 0; overflow-y: auto; padding: 0 var(--w-gutter) 40px; color: var(--w-text); }
	.briefing > :global(.briefing-load) { position: absolute; inset: 0 0 auto; }
	header, .digest { max-width: 68rem; margin: auto; }
	header { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; padding: 18px 0 12px; }
	h2 { font: var(--w-t-title); margin: 0 auto 0 0; }
	nav { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0,1fr); gap: 8px; border-block: var(--w-bw) solid var(--w-line-strong); }
	nav button, .jump { display: flex; align-items: center; gap: 10px; border: none; background: none; font: var(--w-t-label); color: var(--w-mute); cursor: pointer; text-align: start; padding: 12px 0; }
	nav strong { font: var(--w-t-display); color: var(--w-text); }
	nav button.needs strong { color: var(--w-sig); }
	.columns { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0 48px; }
	.columns > div { min-width: 0; }
	.columns.one > div { display: contents; }
	.columns.one section[aria-labelledby="catch-changed"] { order: 1; }
	.columns.one details { order: 2; }
	h3, summary { display: flex; align-items: center; gap: 8px; margin: 22px 0 6px; color: var(--w-text); font: var(--w-t-heading); scroll-margin-top: 12px; }
	small, time, h4 { color: var(--w-faint); font: var(--w-t-mono); }
	h4 { margin: 14px 0 0; }
	summary { display: list-item; cursor: pointer; font: var(--w-t-label); }
	.event { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 14px; }
	time { padding-top: 11px; }
	.question { display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: var(--w-bw) solid var(--w-line); overflow-wrap: anywhere; }
	.question > :first-child { min-width: 0; flex: 1; }
	.question strong { display: block; font: var(--w-t-label); margin: 3px 0; }
	.tag, .mine { margin: 0; color: var(--w-mute); font: var(--w-t-caption); }
	.tag b { color: var(--w-warn); margin-inline-end: 8px; }
	.mine { color: var(--w-accent); margin-inline-end: 8px; }
	.more { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 5px; }
	.jump { color: var(--w-text); padding: 18px 0 4px; }
	:is(nav button, .jump, .link):hover { color: var(--w-accent); }
	:is(button, summary, h3):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.meta { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }

	.row { display: grid; gap: 2px; box-sizing: border-box; width: 100%; margin: 0; padding: 8px 0; border: 0; border-bottom: var(--w-bw) solid var(--w-line); background: none; color: var(--w-text); font: var(--w-t-ui); text-align: start; cursor: pointer; }
	.name { min-width: 0; overflow-wrap: anywhere; }
	.row:hover .name, .link:hover { text-decoration: underline; text-decoration-color: var(--w-line-strong); text-underline-offset: 3px; }
	.link { display: inline; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: start; cursor: pointer; }
	:is(.row, .link):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; border-radius: var(--radius-sm); }

	.stuck { padding-bottom: 8px; border-bottom: var(--w-bw) solid var(--w-line); }
	.stuck .row { border-bottom: 0; padding-bottom: 2px; }
	.unlock { display: block; padding: 3px 0 3px 12px; font: var(--w-t-small); overflow-wrap: anywhere; }
	.unlock > :global(svg) { margin-inline-end: 6px; color: var(--w-faint); vertical-align: -1px; }


	.question .link { color: var(--w-accent); }
	@container briefing (min-width: 48rem) {
		.columns:not(.one) { grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); }
		.review { grid-template-columns: minmax(0,1fr) auto; gap: 12px; }
	}
	@container briefing (width < 48rem) {
		.columns > div { display: contents; }
		section[aria-labelledby="catch-changed"] { order: 1; }
		details { order: 2; }
	}
	@container briefing (max-width: 36rem) {
		h2 { flex: 1 0 100%; }
		nav button { flex-direction: column; align-items: start; gap: 2px; font: var(--w-t-caption); padding-inline-end: 4px; overflow-wrap: anywhere; }
		nav strong { font: var(--w-t-title); }
		.question { flex-wrap: wrap; }
		.question > :first-child { flex-basis: 100%; }
		.row, .link, summary, .jump, .answer, .more button { min-height: 44px; }
	}
</style>
