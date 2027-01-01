<!--
	Automations: each reads as one sentence, says who answers for it and what it did lately. A form is
	filled in here too. One that an AI suggested does nothing until a person turns it on.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _, currentLocale, dateLocale } from '$lib/i18n';
	import { isGuestAccount } from '$lib/guestAccount';
	import { currentUser } from '$lib/presenceIdentity';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { whyNot } from '$lib/business/projectRefusal';
	import { fetchMembers, WorkflowError } from '$lib/business/projectWorkflow';
	import type { ProjectMember } from '$lib/business/sharedCards';
	import { changeRule, dayNames, fetchRules, timeOf, type Rule } from '$lib/business/projectRules';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import RuleAnswers from './RuleAnswers.svelte';
	import RuleForm from './RuleForm.svelte';
	import { begunOn } from '$lib/business/projectDrafts.svelte';

	/** `wanted` is the draft somebody wants to go on with. */
	let { channelId, wanted = '', onOpenCard }: { channelId: string; wanted?: string; onOpenCard: (taskId: string) => void } = $props();
	const id = $props.id();
	let rules = $state<Rule[]>([]);
	let members = $state<ProjectMember[]>([]);
	let loading = $state(true);
	let error = $state('');
	let problem = $state('');
	let saving = $state(false);
	/** `''` for a new one, an id for one that is changed. */
	let editing = $state<string | null>(null);
	let filling = $state<string | null>(null);
	let gone = $state('');
	let live: RoomWatch | undefined;

	const mayDecide = $derived(!!$currentUser && !isGuestAccount($currentUser));
	const nameOf = (user: number | null) => members.find((member) => member.id === user)?.name ?? (user == null ? '' : $_('project_schedule.member_id', { values: { id: user } }));
	const when = (micros: number) => new Date(micros / 1000).toLocaleString($dateLocale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	function sentence(rule: Rule): string {
		const trigger = rule.trigger;
		const card = rule.card.title;
		if (trigger.kind === 'schedule') {
			const names = dayNames($currentLocale ?? undefined);
			return $_('pflow.au_says_schedule', { values: { days: trigger.weekdays.length === 7 ? $_('pflow.au_every_day') : trigger.weekdays.map((day) => names[day]).join(', '), time: timeOf(trigger.minuteOfDay), card } });
		}
		if (trigger.kind === 'card_finished' && trigger.titleHas) return $_('pflow.au_says_card_finished_with', { values: { words: trigger.titleHas, card } });
		if (trigger.kind === 'card_due') return $_('pflow.au_says_card_due', { values: { n: trigger.daysBefore, card } });
		return $_(`pflow.au_says_${trigger.kind}`, { values: { card } });
	}

	async function load(quiet = false): Promise<void> {
		try {
			const [next, people] = await Promise.all([fetchRules(channelId), fetchMembers(channelId).catch(() => null)]);
			rules = next;
			if (people) members = people;
			error = '';
		} catch (cause) {
			const refused = cause instanceof WorkflowError && [401, 403].includes(cause.status);
			if (quiet && !refused) return;
			rules = [];
			error = refused ? $_('project_schedule.access_removed') : $_('pflow.load_failed');
		} finally { loading = false; }
	}
	onMount(() => {
		// What was begun here before is open again.
		const begun = begunOn(channelId, wanted);
		const of = (kind: string) => begun.find((place) => place.startsWith(kind))?.slice(kind.length) ?? null;
		const changing = of('rule:');
		if (mayDecide) editing = changing === 'new' ? '' : changing;
		filling = of('fill:');
		void load().then(() => {
			// Somebody removed what was open here. Words for it can still become a new automation.
			if (error) return;
			if (editing && !rules.some((rule) => rule.ruleId === editing)) { if (begun.includes(`rule:${editing}`)) gone = editing; else editing = null; }
			if (filling && !rules.some((rule) => rule.ruleId === filling && rule.trigger.kind === 'form')) filling = null;
		});
		live = watchRoom({ kind: 'tasks', channelId: () => channelId, busy: () => saving || editing !== null || filling !== null, look: () => load(true) });
		return () => live?.stop();
	});
	async function run(work: () => Promise<unknown>): Promise<void> {
		if (saving) return;
		saving = true;
		problem = '';
		try { await work(); editing = null; filling = null; }
		catch (cause) {
			problem = cause instanceof WorkflowError && cause.status === 429 && !cause.answer?.code ? $_('pflow.au_too_many') : whyNot(cause, { arrived: $_('refused.answers_before') });
		} finally { saving = false; await load(true); live?.settled(); }
	}
	function close(): void { gone = ''; editing = null; filling = null; live?.settled(); }
</script>

<section class="rules" aria-label={$_('pflow.automations')}>
	<LoadLine active={loading} label={$_('pflow.loading')} class="rules-load" />
	<div class="column">
		<header>
			<div><h2>{$_('pflow.automations')}</h2><p>{$_('pflow.au_hint')}</p></div>
			{#if mayDecide && editing === null}<button type="button" class="w-btn w-btn--primary" onclick={() => (editing = '')}><Icon name="plus" size={16} />{$_('pflow.au_new')}</button>{/if}
		</header>
		{#if editing === ''}<RuleForm {channelId} {members} onsaved={() => { close(); void load(true); }} oncancel={close} />
		{:else if gone}<RuleForm {channelId} {members} {gone} onsaved={() => { close(); void load(true); }} oncancel={close} />{/if}
		{#if problem}<Notice title={problem} />{/if}
		{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} />
		{:else if !loading}
			{#each rules as rule (rule.ruleId)}
				{#if editing === rule.ruleId}<RuleForm {channelId} {members} {rule} onsaved={() => { close(); void load(true); }} oncancel={close} />
				{:else}
					<article class="rule" data-state={rule.state} aria-labelledby="{id}-{rule.ruleId}">
						<div class="top"><h4 id="{id}-{rule.ruleId}">{rule.name}</h4>{#if mayDecide && rule.state !== 'suggested'}<Switch labelledby="{id}-{rule.ruleId}" checked={rule.state === 'on'} controlled disabled={saving} onchange={(on) => void run(() => changeRule(channelId, rule, on ? 'on' : 'off'))} />{:else if rule.state !== 'suggested'}<span class="meta">{$_(`pflow.au_state_${rule.state}`)}</span>{/if}</div>
						<p>{sentence(rule)}</p>
						<p class="meta">
							{#if rule.state === 'suggested'}<span class="w-dot w-dot--warn" aria-hidden="true"></span> {$_('pflow.au_suggested', { values: { name: rule.madeByAi ? $_('pflow.name_ai', { values: { name: nameOf(rule.madeByUserId) } }) : nameOf(rule.madeByUserId) } })}
							{:else if rule.turnedOnByUserId != null}{$_('pflow.au_acts_for', { values: { name: nameOf(rule.turnedOnByUserId) } })}{/if}
							{#if rule.card.assigneeUserId != null}{' · '}{$_('pflow.au_goes_to', { values: { name: nameOf(rule.card.assigneeUserId) } })}{/if}
						</p>
						{#if filling === rule.ruleId && rule.trigger.kind === 'form'}
							<!-- Other questions make another form, which puts every answer to its own. -->
							{#key JSON.stringify(rule.trigger.questions)}<RuleAnswers {channelId} {rule} questions={rule.trigger.questions} {saving} oncancel={close} onsend={(send) => void run(send)} />{/key}
						{:else}
							<div class="actions">
								{#if rule.trigger.kind === 'form' && rule.state === 'on'}<button type="button" class="w-btn w-btn--sm w-btn--primary" onclick={() => (filling = rule.ruleId)}>{$_('pflow.au_fill')}</button>{/if}
								{#if mayDecide}
									{#if rule.state === 'suggested'}<button type="button" class="w-btn w-btn--sm w-btn--primary" disabled={saving} onclick={() => void run(() => changeRule(channelId, rule, 'on'))}>{$_('pflow.au_turn_on')}</button>{/if}
									<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={saving} onclick={() => (editing = rule.ruleId)}>{$_('pflow.au_change')}</button>
									<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={saving} aria-label={$_('pflow.rv_remove', { values: { name: rule.name } })} onclick={() => void run(() => changeRule(channelId, rule, 'deleted'))}>{$_('pflow.au_remove')}</button>
								{/if}
							</div>
						{/if}
						{#if rule.runs.length}
							<ul aria-label={$_('pflow.au_lately')}>
								{#each rule.runs.slice(0, 3) as did (did.cause)}<li>{when(did.atMicros)}: {#if did.taskId}<button type="button" class="link" onclick={() => onOpenCard(did.taskId!)}>{$_('pflow.au_did_made')}</button>{:else}{$_(`pflow.au_did_${did.outcome}`)}{/if}{#if did.title && rule.trigger.kind !== 'schedule'}{' · '}{did.title}{/if}{#if did.byUserId != null}{' · '}{nameOf(did.byUserId)}{/if}</li>{/each}
							</ul>
						{/if}
					</article>
				{/if}
			{:else}{#if editing === null}<EmptyState icon="refresh" as="h3" title={$_('pflow.au_none')} text={$_('pflow.au_none_text')} />{/if}{/each}
		{/if}
	</div>
</section>

<style>
	.rules { position: relative; box-sizing: border-box; min-width: 0; overflow-y: auto; padding: 0 var(--w-gutter) 40px; color: var(--w-text); }
	.rules > :global(.rules-load) { position: absolute; inset: 0 0 auto; }
	.column { max-width: 56rem; margin-inline: auto; }
	h2 { margin: 0 0 4px; font: var(--w-t-title); }
	header > div { flex: 1 1 22rem; min-width: 0; }
	header { border-bottom: var(--w-bw) solid var(--w-line-strong); margin-bottom: 14px; }
	header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 24px; min-height: 52px; padding: 20px 0 16px; }
	p, h4 { margin: 0; overflow-wrap: anywhere; }
	header p, .meta, li { color: var(--w-mute); font: var(--w-t-small); }
	.rule { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 14px 0; border-bottom: var(--w-bw) solid var(--w-line); font: var(--w-t-ui); }
	.rule[data-state='off'] > p { color: var(--w-mute); }
	.top { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
	h4 { min-width: 0; font: var(--w-t-heading); }
	.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
	ul { display: grid; gap: 2px; margin: 4px 0 0; padding: 0; list-style: none; }
	li { overflow-wrap: anywhere; }
	.link { padding: 0; border: 0; background: none; color: var(--w-text); font: inherit; text-decoration: underline; text-decoration-color: var(--w-line-strong); text-underline-offset: 3px; cursor: pointer; }
	.link:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; border-radius: var(--radius-sm); }
</style>
