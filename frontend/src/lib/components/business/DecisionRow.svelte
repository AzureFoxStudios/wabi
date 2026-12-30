<!-- One decision: what was asked, the answer, why, who agreed. An idea never looks agreed. -->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { reviewDecision, sourceLink, WorkflowError, type Decision } from '$lib/business/projectWorkflow';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';

	let { channelId, row, nameOf, mayDecide, cardTitle = null, onOpenCard, onchanged, onreplace }: {
		channelId: string; row: Decision; nameOf: (id: number | null) => string; mayDecide: boolean;
		cardTitle?: string | null; onOpenCard: (taskId: string) => void; onchanged: () => void; onreplace?: (row: Decision) => void;
	} = $props();

	let saving = $state(false);
	let error = $state('');
	const link = $derived(sourceLink(row.source));
	const day = (micros: number) => new Date(micros / 1000).toLocaleDateString($currentLocale, { month: 'short', day: 'numeric' });
	const by = $derived(row.suggestedByAi ? $_('pflow.name_ai', { values: { name: nameOf(row.suggestedByUserId) } }) : nameOf(row.suggestedByUserId));
	const DOT = { approved: 'w-dot--ok', suggested: 'w-dot--warn', declined: 'w-dot--off', replaced: 'w-dot--off' };

	async function decide(approve: boolean): Promise<void> {
		if (saving) return;
		saving = true;
		error = '';
		try { await reviewDecision(channelId, row, approve); onchanged(); }
		catch (cause) {
			const status = cause instanceof WorkflowError ? cause.status : 0;
			error = status === 409 ? $_('pflow.save_changed') : status === 403 ? $_('pflow.not_allowed') : $_('pflow.save_failed');
			if (status === 409) onchanged();
		} finally { saving = false; }
	}
</script>

<article class="decision" class:past={row.state === 'declined' || row.state === 'replaced'} data-state={row.state}>
	<p class="state"><span class="w-dot {DOT[row.state]}" aria-hidden="true"></span>{$_(`pflow.state_${row.state}`)}</p>
	<h4>{row.question}</h4>
	<p class="answer">{row.answer}</p>
	{#if row.reason}<p class="why"><b>{$_('pflow.because')}</b> {row.reason}</p>{/if}
	{#if row.decidedNote}<p class="why">{row.decidedNote}</p>{/if}
	<p class="meta">
		{#if row.state === 'suggested'}{$_('pflow.suggested_by', { values: { name: by, date: day(row.createdAtMicros) } })}
		{:else if row.state === 'declined'}{$_('pflow.declined_by', { values: { name: nameOf(row.decidedByUserId), date: day(row.decidedAtMicros ?? row.updatedAtMicros) } })}
		{:else}{$_('pflow.agreed_by', { values: { name: nameOf(row.decidedByUserId), date: day(row.decidedAtMicros ?? row.updatedAtMicros) } })}{/if}
		{#if row.state !== 'suggested' && row.suggestedByUserId !== row.decidedByUserId}<span>{$_('pflow.idea_of', { values: { name: by } })}</span>{/if}
		{#if row.source}<span>{#if link}<a href={link} target="_blank" rel="noopener noreferrer">{$_('pflow.source_open')}<Icon name="externalLink" size={12} /></a>{:else}{row.source}{/if}</span>{/if}
		{#if row.taskId && cardTitle}<span><button type="button" onclick={() => onOpenCard(row.taskId!)}>{cardTitle}</button></span>{/if}
	</p>
	{#if error}<Notice title={error} />{/if}
	{#if mayDecide && row.state === 'suggested'}
		<div class="actions">
			<button type="button" class="w-btn w-btn--sm w-btn--primary" disabled={saving} aria-label={$_('pflow.agree_aria', { values: { question: row.question } })} onclick={() => void decide(true)}>{$_('pflow.agree')}</button>
			<button type="button" class="w-btn w-btn--sm" disabled={saving} aria-label={$_('pflow.decline_aria', { values: { question: row.question } })} onclick={() => void decide(false)}>{$_('pflow.decline')}</button>
		</div>
	{:else if mayDecide && row.state === 'approved' && onreplace}
		<div class="actions"><button type="button" class="w-btn w-btn--sm w-btn--quiet change" onclick={() => onreplace(row)}>{$_('pflow.change')}</button></div>
	{/if}
</article>

<style>
	.decision { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; padding: 14px 0; border-bottom: var(--w-bw) solid var(--w-line); }
	.decision p, h4 { margin: 0; overflow-wrap: anywhere; }
	.state { display: flex; align-items: center; gap: 8px; color: var(--w-mute); font: var(--w-t-micro); }
	h4 { color: var(--w-mute); font: var(--w-t-small); }
	.answer { color: var(--w-text); font: var(--w-t-heading); white-space: pre-wrap; }
	.why { color: var(--w-text); font: var(--w-t-small); white-space: pre-wrap; }
	.why b { color: var(--w-mute); font-weight: 500; }
	.past .answer { color: var(--w-mute); text-decoration: line-through; text-decoration-color: var(--w-line-strong); }
	.meta { color: var(--w-mute); font: var(--w-t-micro); }
	.meta > span::before { content: ' · '; }
	.meta :is(a, button) { display: inline; padding: 0; border: 0; background: none; color: var(--w-text); font: inherit; text-align: start; text-decoration: underline; text-decoration-color: var(--w-line-strong); text-underline-offset: 3px; cursor: pointer; }
	.meta a > :global(svg) { margin-inline-start: 3px; vertical-align: -1px; }
	.meta :is(a, button):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; border-radius: var(--radius-sm); }
	.actions { display: flex; gap: 8px; margin-top: 6px; }
	.change { margin-inline-start: -10px; }
</style>
