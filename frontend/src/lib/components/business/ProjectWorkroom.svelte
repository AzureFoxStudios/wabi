<!--
	Workroom: who says they are at work in this project, who has time, and which cards wait for somebody
	to take them over. It shows what was said and when. A card that is in progress while its holder says
	nothing stands under its own heading, because nobody knows more than that.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { getStoredDbUserId } from '$lib/authSession';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { getServerUrl } from '$lib/serverUrl';
	import { fetchMembers, WorkflowError, type CardLine } from '$lib/business/projectWorkflow';
	import type { ProjectMember } from '$lib/business/sharedCards';
	import { answerOffer, checkIn, checkOut, DOINGS, fetchOpenCards, fetchWorkroom, inOrder, minutesAgo, offerCard, type Doing, type Handover, type Workroom } from '$lib/business/projectWorkroom';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';

	let { channelId, onOpenCard }: { channelId: string; onOpenCard: (taskId: string) => void } = $props();
	const id = $props.id();
	let data = $state<Workroom | null>(null);
	let members = $state<ProjectMember[]>([]);
	let cards = $state<CardLine[]>([]);
	let loading = $state(true);
	let error = $state('');
	let problem = $state('');
	let saving = $state(false);
	let me = $state<number | null>(null);
	let doing = $state<string>('working');
	let doingCard = $state('');
	let note = $state('');
	let offering = $state(false);
	let operationId = '';
	let offered = $state('');
	let toUser = $state('');
	let done = $state('');
	let left = $state('');
	let live: RoomWatch | undefined;

	const names = $derived(Object.fromEntries(members.map((member) => [member.id, member.name])));
	const nameOf = (user: number | null) => (user == null ? '' : names[user] ?? $_('project_schedule.member_id', { values: { id: user } }));
	const who = (user: number, ai: boolean) => (ai ? $_('pflow.name_ai', { values: { name: nameOf(user) } }) : nameOf(user));
	const isAi = (user: number) => members.some((member) => member.id === user && member.isBot);
	const ago = (micros: number) => {
		const minutes = minutesAgo(micros, data?.asOfMicros ?? micros);
		if (minutes < 1) return $_('pflow.wr_now');
		return minutes < 60 ? $_('pflow.wr_minutes', { values: { n: minutes } }) : $_('pflow.wr_hours', { values: { n: Math.floor(minutes / 60) } });
	};
	const mine = $derived(data?.people.find((row) => row.userId === me) ?? null);
	const DOT = { working: 'w-dot--ok', needs_person: 'w-dot--danger', waiting: 'w-dot--warn', free: 'w-dot--accent' };
	const cardOptions = $derived([{ value: '', label: $_('pflow.wr_no_card') }, ...cards.map((card) => ({ value: card.taskId, label: card.title }))]);
	const toOptions = $derived([{ value: '', label: $_('pflow.wr_anybody') }, ...members.filter((member) => member.id !== me).map((member) => ({ value: String(member.id), label: who(member.id, member.isBot) }))]);

	async function load(quiet = false): Promise<void> {
		try {
			const [next, people, open] = await Promise.all([fetchWorkroom(channelId), fetchMembers(channelId).catch(() => null), fetchOpenCards(channelId).catch(() => null)]);
			data = next;
			if (people) members = people;
			if (open) cards = open;
			error = '';
		} catch (cause) {
			const refused = cause instanceof WorkflowError && [401, 403].includes(cause.status);
			if (quiet && data && !refused) return;
			data = null;
			error = refused ? $_('project_schedule.access_removed') : $_('pflow.load_failed');
		} finally { loading = false; }
	}
	onMount(() => {
		me = getStoredDbUserId(getServerUrl());
		void load();
		live = watchRoom({ kind: 'tasks', channelId: () => channelId, busy: () => saving, look: () => load(true) });
		return () => live?.stop();
	});
	async function run(work: () => Promise<unknown>): Promise<boolean> {
		if (saving) return false;
		saving = true;
		problem = '';
		try { await work(); return true; }
		catch (cause) {
			const status = cause instanceof WorkflowError ? cause.status : 0;
			problem = status === 409 ? $_('pflow.wr_changed') : status === 403 ? $_('pflow.rv_not_allowed') : $_('pflow.rv_save_failed');
			return false;
		} finally { saving = false; void load(true); }
	}
	const say = () => run(() => checkIn(channelId, { state: doing as Doing, note: note.trim(), ...(doingCard ? { taskId: doingCard } : {}) }));
	function startOffer(): void { offering = true; operationId = crypto.randomUUID(); offered = ''; toUser = ''; done = ''; left = ''; }
	async function sendOffer(): Promise<void> {
		if (!offered || !left.trim()) return;
		if (await run(() => offerCard(channelId, { operationId, taskId: offered, ...(toUser ? { toUserId: Number(toUser) } : {}), done: done.trim(), left: left.trim() }))) offering = false;
	}
	const answer = (row: Handover, words: 'accept' | 'decline' | 'take_back') => run(() => answerOffer(channelId, row, words));
</script>

<section class="workroom" aria-label={$_('pflow.workroom')}>
	<LoadLine active={loading} label={$_('pflow.loading')} class="workroom-load" />
	<div class="intro">
		<h2>{$_('pflow.workroom')}</h2>
		<p class="hint">{$_('pflow.wr_hint')}</p>
	</div>
	{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} />
	{:else if data}
		<form class="me" aria-label={$_('pflow.wr_me')} onsubmit={(event) => { event.preventDefault(); void say(); }}>
			<Select label={$_('pflow.wr_i')} heading={$_('pflow.wr_i')} options={DOINGS.map((value) => ({ value, label: $_(`pflow.wr_doing_${value}`) }))} bind:value={doing} />
			<Select label={$_('pflow.wr_card')} heading={$_('pflow.wr_card')} options={cardOptions} bind:value={doingCard} />
			<input class="w-field" maxlength="300" aria-label={$_('pflow.wr_note')} placeholder={$_('pflow.wr_note')} bind:value={note} />
			<button type="submit" class="w-btn w-btn--primary" disabled={saving}>{$_('pflow.wr_say')}</button>
			{#if mine}<button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={() => void run(() => checkOut(channelId))}>{$_('pflow.wr_stop')}</button>{/if}
		</form>
		{#if problem}<Notice title={problem} />{/if}
		<section aria-labelledby="{id}-people">
			<h3 id="{id}-people">{$_('pflow.wr_people')}</h3>
			{#each inOrder(data.people) as row (row.userId)}
				<div class="person" class:stale={!row.fresh} data-state={row.fresh ? row.state : 'unknown'}>
					<span class="w-dot {row.fresh ? DOT[row.state] : 'w-dot--off'}" aria-hidden="true"></span>
					<p><b>{who(row.userId, row.byAi)}</b> <span>{row.fresh ? $_(`pflow.wr_doing_${row.state}`) : $_('pflow.wr_unknown')}</span>{#if row.freeFor}<span>{' · '}{$_('pflow.wr_free_for', { values: { n: row.freeFor } })}</span>{/if}</p>
					{#if row.taskId && row.taskTitle}<button type="button" class="link" onclick={() => onOpenCard(row.taskId!)}>{row.taskTitle}</button>{/if}
					{#if row.note}<p class="note">{row.note}</p>{/if}
					<p class="meta">{$_(row.fresh ? 'pflow.wr_said' : 'pflow.wr_last_said', { values: { when: ago(row.heardAtMicros) } })}</p>
				</div>
			{:else}<p class="meta">{$_('pflow.wr_nobody')}</p>{/each}
		</section>
		<section aria-labelledby="{id}-offers">
			<header><h3 id="{id}-offers">{$_('pflow.wr_offers')}</h3>{#if !offering}<button type="button" class="w-btn w-btn--sm" onclick={startOffer}><Icon name="plus" size={14} />{$_('pflow.wr_offer')}</button>{/if}</header>
			{#if offering}
				<form class="offer-form" aria-label={$_('pflow.wr_offer')} onsubmit={(event) => { event.preventDefault(); void sendOffer(); }}>
					<Select label={$_('pflow.wr_card')} heading={$_('pflow.wr_card')} options={cardOptions.slice(1)} placeholder={$_('pflow.wr_pick')} bind:value={offered} />
					<Select label={$_('pflow.wr_to')} heading={$_('pflow.wr_to')} options={toOptions} bind:value={toUser} />
					<div><label class="w-label" for="{id}-done">{$_('pflow.wr_done')}</label><textarea id="{id}-done" class="w-field" rows="2" maxlength="2000" bind:value={done}></textarea></div>
					<div><label class="w-label" for="{id}-left">{$_('pflow.wr_left')}</label><textarea id="{id}-left" class="w-field" rows="2" maxlength="2000" required bind:value={left}></textarea></div>
					<footer><button type="submit" class="w-btn w-btn--primary" disabled={saving || !offered || !left.trim()}>{$_('pflow.wr_send')}</button><button type="button" class="w-btn w-btn--quiet" onclick={() => (offering = false)}>{$_('common.cancel')}</button></footer>
				</form>
			{/if}
			{#each data.offers as row (row.handoverId)}
				<div class="offer">
					<button type="button" class="link" onclick={() => onOpenCard(row.taskId)}>{row.taskTitle}</button>
					<p class="meta">{row.toUserId == null ? $_('pflow.wr_from', { values: { name: who(row.fromUserId, row.fromAi) } }) : $_('pflow.wr_from_to', { values: { name: who(row.fromUserId, row.fromAi), to: who(row.toUserId, isAi(row.toUserId)) } })}{' · '}{$_('pflow.wr_not_taken')}{' · '}{ago(row.createdAtMicros)}</p>
					{#if row.done}<p class="note"><b>{$_('pflow.wr_done')}:</b> {row.done}</p>{/if}
					<p class="note"><b>{$_('pflow.wr_left')}:</b> {row.left}</p>
					<div class="actions">
						{#if row.toUserId === me || (row.toUserId == null && row.fromUserId !== me)}<button type="button" class="w-btn w-btn--sm w-btn--primary" disabled={saving} onclick={() => void answer(row, 'accept')}>{$_('pflow.wr_take')}</button>{/if}
						{#if row.toUserId === me}<button type="button" class="w-btn w-btn--sm" disabled={saving} onclick={() => void answer(row, 'decline')}>{$_('pflow.decline')}</button>{/if}
						{#if row.toUserId !== me}<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={saving} onclick={() => void answer(row, 'take_back')}>{$_('pflow.rv_withdraw')}</button>{/if}
					</div>
				</div>
			{:else}{#if !offering}<p class="meta">{$_('pflow.wr_no_offers')}</p>{/if}{/each}
			{#each data.answered.slice(0, 5) as row (row.handoverId)}<p class="meta">{$_(`pflow.wr_was_${row.state}`, { values: { title: row.taskTitle ?? '', name: row.answeredByUserId == null ? '' : who(row.answeredByUserId, isAi(row.answeredByUserId)) } })}{' · '}{ago(row.updatedAtMicros)}</p>{/each}
		</section>
		{#if data.silent.length}
			<section aria-labelledby="{id}-silent">
				<h3 id="{id}-silent">{$_('pflow.wr_silent')}</h3>
				<p class="meta">{$_('pflow.wr_silent_hint')}</p>
				{#each data.silent as card (card.taskId)}<p class="silent"><button type="button" class="link" onclick={() => onOpenCard(card.taskId)}>{card.title}</button> <span class="meta">{card.assigneeUserId == null ? $_('kan.opt_unassigned') : who(card.assigneeUserId, isAi(card.assigneeUserId))}</span></p>{/each}
			</section>
		{/if}
		{#if data.computers.length}
			<section aria-labelledby="{id}-computers">
				<h3 id="{id}-computers">{$_('pflow.wr_computers')}</h3>
				{#each data.computers as computer (computer.workerId)}<p class="silent"><span class="w-dot {computer.connected ? 'w-dot--ok' : 'w-dot--off'}" aria-hidden="true"></span> {computer.name} <span class="meta">{computer.model}{' · '}{computer.connected ? $_('pflow.wr_running', { values: { n: computer.running } }) : $_('pflow.wr_last_said', { values: { when: ago(computer.lastSeenMicros) } })}</span></p>{/each}
			</section>
		{/if}
		{#if data.yourComputer}
			<section aria-labelledby="{id}-yours">
				<h3 id="{id}-yours">{$_('pflow.wr_yours')}</h3>
				<p class="meta">{$_('pflow.wr_yours_hint')}{#if !data.yourComputer.connected}{' '}{$_('pflow.wr_last_said', { values: { when: ago(data.yourComputer.lastSeenMillis * 1000) } })}{/if}</p>
				{#each data.yourComputer.sessions as session (session.sessionId)}<p class="silent"><a href={session.link} target="_blank" rel="noopener noreferrer">{session.title}<Icon name="externalLink" size={12} /></a> <span class="meta">{session.waitingForPerson ? $_('pflow.wr_doing_needs_person') : session.status}{' · '}{session.model}</span></p>{/each}
			</section>
		{/if}
	{/if}
</section>

<style>
	.workroom { position: relative; display: flex; flex-direction: column; gap: 18px; box-sizing: border-box; min-width: 0; overflow-y: auto; padding: 14px var(--w-gutter) 40px; color: var(--w-text); }
	.workroom > :global(.workroom-load) { position: absolute; inset: 0 0 auto; }
	.workroom > * { flex: none; width: min(100%, 56rem); margin-inline: auto; }
	p { margin: 0; overflow-wrap: anywhere; }
	.hint, .meta { color: var(--w-mute); font: var(--w-t-small); }
	h2 { margin: 4px 0; font: var(--w-t-title); }
	h3 { margin: 0; font: var(--w-t-heading); }
	.intro, .me { padding-bottom: 14px; border-bottom: var(--w-bw) solid var(--w-line); }
	.offer > .link { font: var(--w-t-label); }
	.silent { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 4px 12px; padding-block: 6px; border-bottom: var(--w-bw) solid var(--w-line); }
	section > section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; }
	header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
	.me { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.me input { flex: 1 1 14rem; min-width: 0; }
	.person { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 10px; align-items: baseline; padding: 10px 0; border-bottom: var(--w-bw) solid var(--w-line); font: var(--w-t-ui); }
	.person > :not(.w-dot) { grid-column: 2; }
	.person b { font-weight: 500; }
	.stale { color: var(--w-mute); }
	.note { font: var(--w-t-small); white-space: pre-wrap; }
	.note b { color: var(--w-mute); font-weight: 500; }
	.offer { display: grid; justify-items: start; gap: 4px; padding: 10px 0; border-bottom: var(--w-bw) solid var(--w-line); }
	.offer-form { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; padding: 8px 0 16px; }
	.offer-form > div { display: flex; flex-direction: column; width: 100%; }
	textarea.w-field { font: var(--w-t-ui); }
	footer, .actions { display: flex; flex-wrap: wrap; gap: 8px; }
	.actions { margin-top: 4px; }
	.silent { font: var(--w-t-ui); }
	.link, a { padding: 0; border: 0; background: none; color: var(--w-text); font: var(--w-t-ui); text-align: start; text-decoration: underline; text-decoration-color: var(--w-line-strong); text-underline-offset: 3px; overflow-wrap: anywhere; cursor: pointer; }
	:is(.link, a):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; border-radius: var(--radius-sm); }
</style>
