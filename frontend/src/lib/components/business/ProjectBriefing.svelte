<!--
	Catch up: what waits for a person, what can start, what is stuck, and what moved since the last
	look. The server puts it together from the project's own cards, decisions, wiki and forum; no AI
	writes it. "In progress" is what the card says, never a claim that somebody is at work right now.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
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
			? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
			: date.toLocaleDateString([], { month: 'short', day: 'numeric' });
	}
	const due = (millis: number) => new Date(millis).toLocaleDateString([], { month: 'short', day: 'numeric' });
	const spans = $derived([
		...(looked == null ? [] : [{ value: 'look', label: $_('pflow.since_look', { values: { when: new Date(looked).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) } }) }]),
		{ value: 'day', label: $_('pflow.past_day') }, { value: 'days3', label: $_('pflow.past_3_days') },
		{ value: 'week', label: $_('pflow.past_week') }, { value: 'month', label: $_('pflow.past_month') }
	]);
	const since = () => (span === 'look' && looked != null ? looked : Date.now() - SPANS[span as keyof typeof SPANS]);
	const quietNow = $derived(!!data && !data.changes.total && !data.decided.total && !data.reviewed.total && !data.pages.total && !data.threads.total);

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
		const account = getStoredDbUserId(server);
		looked = account == null ? null : lastLook(server, account, channelId, Date.now());
		if (looked != null) span = 'look';
		void load();
		live = watchRoom({ kind: 'tasks', channelId: () => channelId, busy: () => !!answering, look: () => load(true) });
		return () => { epoch++; live?.stop(); };
	});
	function closeAnswer(): void { answering = ''; live?.settled(); }
</script>

{#snippet more(part: { items: unknown[]; total: number })}
	{#if part.total > part.items.length}<p class="meta">{$_('pflow.more_rows', { values: { n: part.total - part.items.length } })}</p>{/if}
{/snippet}
{#snippet cardRow(card: CardLine, note: string)}
	<button type="button" class="row" onclick={() => onOpenCard(card.taskId)}><span class="name">{card.title}</span>{#if note}<span class="meta">{note}</span>{/if}</button>
{/snippet}

<section class="briefing" aria-label={$_('pflow.catch_up')}>
	<LoadLine active={loading} label={$_('pflow.loading')} class="briefing-load" />
	<header>
		<Select label={$_('pflow.since')} heading={$_('pflow.since')} options={spans} bind:value={span} onchange={() => void load()} />
		<Tooltip text={$_('network_health.refresh')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('network_health.refresh')} disabled={loading} onclick={() => void load()}><Icon name="refresh" /></button></Tooltip>
	</header>
	{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} />
	{:else if data}
		<div class="columns">
			<div class="side">
				<section aria-labelledby="catch-needs">
					<h3 id="catch-needs">{#if data.questions.total + data.suggestions.total + data.reviews.total}<span class="w-dot w-dot--accent" aria-hidden="true"></span>{/if}{$_('pflow.needs_person')}</h3>
					{#each data.questions.items as card (card.taskId)}
						<div class="question">
							{#if answering === card.taskId}
								<DecisionForm {channelId} card={{ taskId: card.taskId, question: card.decision.question }} fallback={card.decision.fallback} onsaved={() => { closeAnswer(); void load(true); }} oncancel={closeAnswer} />
							{:else}
								<strong>{card.decision.question}</strong>
								<p class="meta"><button type="button" class="link" onclick={() => onOpenCard(card.taskId)}>{card.title}</button>{#if card.decision.deadlineMillis != null}{' · '}{$_('project_map.answer_by', { values: { date: due(card.decision.deadlineMillis) } })}{/if}{#if card.decision.fallback}{' · '}{$_('project_map.no_reply', { values: { fallback: card.decision.fallback } })}{/if}</p>
								{#if mayDecide}<button type="button" class="w-btn w-btn--sm answer" aria-label={$_('pflow.answer_aria', { values: { question: card.decision.question } })} onclick={() => (answering = card.taskId)}>{$_('pflow.answer_it')}</button>{/if}
							{/if}
						</div>
					{/each}
					{@render more(data.questions)}
					{#each data.suggestions.items as row (row.decisionId)}
						<DecisionRow {channelId} {row} {nameOf} {mayDecide} cardTitle={row.taskId ? $_('pflow.open_card') : null} {onOpenCard} onchanged={() => void load(true)} />
					{/each}
					{@render more(data.suggestions)}
					{#each data.reviews.items as row (row.reviewId)}
						<button type="button" class="row" onclick={onOpenReviews}><span class="name">{row.title}</span><span class="meta">{$_('pflow.rv_waits')}{' · '}{row.askedByAi ? $_('pflow.name_ai', { values: { name: nameOf(row.askedByUserId) } }) : nameOf(row.askedByUserId)}{' · '}{when(row.updatedAtMicros)}</span></button>
					{/each}
					{@render more(data.reviews)}
					{#if !data.questions.total && !data.suggestions.total && !data.reviews.total}<p class="meta">{$_('pflow.nothing_needs')}</p>{/if}
				</section>
				<section aria-labelledby="catch-ready">
					<h3 id="catch-ready">{$_('pflow.ready')}</h3>
					{#each data.ready.items.slice(0, 8) as card (card.taskId)}
						{@render cardRow(card, [card.yours ? $_('pflow.yours') : '', card.priority === 'urgent' ? $_('project_map.urgent') : '', card.dueDateMillis != null ? $_('project_map.due', { values: { date: due(card.dueDateMillis) } }) : '', card.waitedForBy.length ? $_('pflow.unlocks', { values: { n: card.waitedForBy.length } }) : ''].filter(Boolean).join(' · '))}
					{:else}<p class="meta">{$_('pflow.nothing_ready')}</p>{/each}
					{@render more({ items: data.ready.items.slice(0, 8), total: data.ready.total })}
				</section>
				<section aria-labelledby="catch-blocked">
					<h3 id="catch-blocked">{#if data.blocked.total}<span class="w-dot w-dot--danger" aria-hidden="true"></span>{/if}{$_('pflow.blocked')}</h3>
					{#each data.blocked.items as card (card.taskId)}
						<div class="stuck">
							{@render cardRow(card, card.blockedReason ?? '')}
							{#each card.waitsOn as other (other.taskId)}
								<button type="button" class="link unlock" onclick={() => onOpenCard(other.taskId)}><Icon name="arrowRight" size={12} />{$_('pflow.first', { values: { title: other.title } })} <span class="meta">{stage(other.status)}{#if other.assigneeUserId != null}{' · '}{nameOf(other.assigneeUserId)}{/if}</span></button>
							{/each}
						</div>
					{:else}<p class="meta">{$_('pflow.nothing_blocked')}</p>{/each}
					{@render more(data.blocked)}
				</section>
			</div>
			<div class="side">
				<section aria-labelledby="catch-changed">
					<h3 id="catch-changed">{$_('pflow.changed')}</h3>
					{#if quietNow}<p class="meta">{$_('pflow.nothing_changed')}</p>{/if}
					{#each data.changes.items as card (card.taskId)}
						<button type="button" class="row" onclick={() => onOpenCard(card.taskId)}><span class="name">{card.title}</span><span class="meta">{card.news.map((news) => $_(`pflow.news_${news}`)).join(', ')}{' · '}{people(card.byUserIds)}{' · '}{when(card.atMicros)}</span></button>
					{/each}
					{@render more(data.changes)}
					{#each data.reviewed.items as row (row.reviewId)}
						<button type="button" class="row" onclick={onOpenReviews}><span class="name">{row.title}</span><span class="meta">{$_(`pflow.rv_state_${row.state}`)}{' · '}{when(row.updatedAtMicros)}</span></button>
					{/each}
					{@render more(data.reviewed)}
					{#each data.pages.items as page (page.pageId)}
						<button type="button" class="row" onclick={() => setPendingNav({ kind: 'wiki_page', channelId, pageId: page.pageId })}><span class="name">{page.title}</span><span class="meta">{$_(page.isNew ? 'pflow.page_new' : 'pflow.page_changed')}{' · '}{when(page.updatedAtMicros)}</span></button>
					{/each}
					{@render more(data.pages)}
					{#each data.threads.items as thread (thread.threadId)}
						<button type="button" class="row" onclick={() => setPendingNav({ kind: 'forum_post', channelId, postId: thread.threadId })}><span class="name">{thread.title}</span><span class="meta">{thread.isNew ? $_('pflow.thread_new') : $_('pflow.thread_posts', { values: { n: thread.newPosts } })}{' · '}{when(thread.lastPostAtMicros)}</span></button>
					{/each}
					{@render more(data.threads)}
				</section>
				{#if data.decided.total}
					<section aria-labelledby="catch-decided">
						<h3 id="catch-decided">{$_('pflow.decided')}</h3>
						{#each data.decided.items as row (row.decisionId)}
							<button type="button" class="row" onclick={onOpenDecisions}><span class="name">{row.question}</span><span class="meta">{$_(`pflow.state_${row.state}`)}: {row.answer}</span></button>
						{/each}
						{@render more(data.decided)}
					</section>
				{/if}
				<section aria-labelledby="catch-doing">
					<h3 id="catch-doing">{$_('project_map.in_progress')}</h3>
					{#each data.inProgress.items as card (card.taskId)}
						{@render cardRow(card, `${card.assigneeUserId == null ? $_('kan.opt_unassigned') : nameOf(card.assigneeUserId)} · ${$_('pflow.card_changed_at', { values: { when: when(card.updatedAtMicros) } })}`)}
					{:else}<p class="meta">{$_('pflow.nothing_doing')}</p>{/each}
					{@render more(data.inProgress)}
				</section>
			</div>
		</div>
	{/if}
</section>

<style>
	.briefing { position: relative; container: briefing / inline-size; box-sizing: border-box; min-width: 0; overflow-y: auto; padding: 0 var(--w-gutter) 40px; color: var(--w-text); }
	.briefing > :global(.briefing-load) { position: absolute; inset: 0 0 auto; }
	header { display: flex; align-items: center; gap: 4px; min-height: 52px; padding: 10px 0; box-sizing: border-box; }
	.columns { display: grid; grid-template-columns: minmax(0, 1fr); gap: 28px 40px; }
	.side { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 28px; min-width: 0; }
	.side > section { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; }
	h3 { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; color: var(--w-faint); font: var(--w-t-kicker); letter-spacing: 0.12em; text-transform: uppercase; }
	.meta { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }

	.row { display: grid; gap: 2px; box-sizing: border-box; width: 100%; margin: 0; padding: 8px 0; border: 0; border-bottom: var(--w-bw) solid var(--w-line); background: none; color: var(--w-text); font: var(--w-t-ui); text-align: start; cursor: pointer; }
	.name { min-width: 0; overflow-wrap: anywhere; }
	.row:hover .name, .link:hover { text-decoration: underline; text-decoration-color: var(--w-line-strong); text-underline-offset: 3px; }
	.link { display: inline; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: start; cursor: pointer; }
	:is(.row, .link):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; border-radius: var(--radius-sm); }

	.question { display: grid; gap: 4px; padding: 8px 0 12px; border-bottom: var(--w-bw) solid var(--w-line); }
	.question strong { font: var(--w-t-heading); overflow-wrap: anywhere; }
	.answer { justify-self: start; margin-top: 4px; }
	.stuck { padding-bottom: 8px; border-bottom: var(--w-bw) solid var(--w-line); }
	.stuck .row { border-bottom: 0; padding-bottom: 2px; }
	.unlock { display: block; padding: 3px 0 3px 12px; font: var(--w-t-small); overflow-wrap: anywhere; }
	.unlock > :global(svg) { margin-inline-end: 6px; color: var(--w-faint); vertical-align: -1px; }

	@container briefing (min-width: 46rem) { .columns { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); } }
</style>
