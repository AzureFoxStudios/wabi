<!--
	One piece of work that waits for a look: what to look at, what was checked and what was left out,
	and what each person or AI said. An AI's approval reads as advice, never as approved.
-->
<script lang="ts">
	import { thing } from '$lib/context-menu/thing';
	import { pictureThing, uploadThing } from '$lib/context-menu/pictureThing';
	import { _, dateLocale } from '$lib/i18n';
	import { mediaUrl } from '$lib/mediaUrl';
	import { openUploadAndTell } from '$lib/openUpload';
	import { whyNot, WorkflowError } from '$lib/business/projectRefusal';
	import { isPicture, judgeReview, picturePair, withdrawReview, type Review, type ReviewItem, type Verdict, type VerdictKind } from '$lib/business/projectReviews';
	import { keepForm } from '$lib/business/projectDrafts.svelte';
	import { untrack } from 'svelte';
	import DraftNote from '$lib/components/ui/DraftNote.svelte';
	import LoreChatCitation from '$lib/components/lore/LoreChatCitation.svelte';
	import LoreImageCompare from '$lib/components/lore/LoreImageCompare.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';

	let { channelId, row, nameOf, mayJudge, onOpenCard, onchanged, onagain, onbusy }: {
		channelId: string; row: Review; nameOf: (id: number | null) => string; mayJudge: boolean;
		onOpenCard: (taskId: string) => void; onchanged: () => void; onagain: (row: Review) => void;
		/** While somebody writes, the list must not be drawn anew under their hands. */
		onbusy: (busy: boolean) => void;
	} = $props();

	const id = $props.id();
	const words = $state({ note: '' });
	const draft = untrack(() => keepForm(channelId, `verdict:${row.reviewId}`, words, { revision: row.round, arrived: () => { words.note = ''; onbusy(false); onchanged(); } }));
	const wasRound = draft.before?.revision ?? untrack(() => row.round);
	let missing = $state(false);
	let saving = $state(false);
	let error = $state('');
	const pair = $derived(picturePair(row.items));
	const pictures = $derived(row.items.filter((item) => isPicture(item) && item !== pair?.before && item !== pair?.after));
	const others = $derived(row.items.filter((item) => !isPicture(item)));
	const over = $derived(row.state === 'withdrawn');
	const DOT = { open: 'w-dot--warn', approved: 'w-dot--ok', changes_requested: 'w-dot--danger', withdrawn: 'w-dot--off' };
	const MARK = { passed: 'check', failed: 'x', not_run: 'minus' } as const;
	const who = (userId: number, ai: boolean) => (ai ? $_('pflow.name_ai', { values: { name: nameOf(userId) } }) : nameOf(userId));
	const day = (micros: number) => new Date(micros / 1000).toLocaleString($dateLocale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	const said = (row: Verdict) => $_(`pflow.rv_${row.byAi ? 'ai_' : ''}said_${row.verdict}`, { values: { name: who(row.userId, row.byAi) } });
	const roleName = (item: ReviewItem) => (item.role === 'reference' ? item.label : `${$_(`pflow.rv_role_${item.role}`)}: ${item.label}`);

	async function run(work: () => Promise<unknown>): Promise<void> {
		if (saving) return;
		saving = true;
		error = '';
		try { await work(); onchanged(); }
		catch (cause) {
			error = whyNot(cause);
			if (cause instanceof WorkflowError && cause.status === 409) onchanged();
		} finally { saving = false; }
	}
	function say(verdict: VerdictKind): void {
		missing = verdict !== 'approve' && !words.note.trim();
		const note = words.note.trim();
		if (!missing) void run(async () => {
			await draft.send<Review>({ what: 'verdict', id: row.reviewId, round: row.round, before: row.verdicts.length, verdict, note }, ({ onto }) => judgeReview(channelId, onto ?? row, verdict, note));
			words.note = '';
			onbusy(false);
		});
	}
</script>

<article class="review" data-state={row.state} aria-labelledby="{id}-title">
	<p class="state"><span class="w-dot {row.wentInWith ? 'w-dot--ok' : DOT[row.state]}" aria-hidden="true"></span>{row.wentInWith ? $_('pflow.rv_went_in', { values: { with: row.wentInWith } }) : $_(`pflow.rv_state_${row.state}`)}<span>{$_(`pflow.rv_kind_${row.kind}`)}</span>{#if row.round > 1}<span>{$_('pflow.rv_round', { values: { n: row.round } })}</span>{/if}</p>
	<h4 id="{id}-title">{row.title}</h4>
	<p class="meta">{$_('pflow.rv_asked_by', { values: { name: who(row.askedByUserId, row.askedByAi), date: day(row.createdAtMicros) } })}{#if row.taskId}{' · '}<button type="button" class="link" onclick={() => onOpenCard(row.taskId!)}>{$_('pflow.open_card')}</button>{/if}</p>
	{#if row.summary}<p class="text">{row.summary}</p>{/if}
	{#if pair}<div class="pair"><LoreImageCompare before={mediaUrl(pair.before.link)} after={mediaUrl(pair.after.link)} /></div>{/if}
	{#if pictures.length}<div class="pictures">{#each pictures as item}<button type="button" use:thing={pictureThing({ title: item.label || roleName(item), url: item.link, open: () => void openUploadAndTell(mediaUrl(item.link), { name: item.label }) })} aria-label={roleName(item)} onclick={() => void openUploadAndTell(mediaUrl(item.link), { name: item.label })}><img src={mediaUrl(item.link)} alt={roleName(item)} loading="lazy" /></button>{/each}</div>{/if}
	{#if others.length}
		<ul class="items">
			{#each others as item}
				<li>
					{#if item.lore}<LoreChatCitation path={item.lore.path} startLine={item.lore.startLine ?? undefined} endLine={item.lore.endLine ?? undefined} {channelId} />{#if item.lore.revision}<span class="meta">{$_('pflow.rv_revision', { values: { revision: item.lore.revision } })}</span>{/if}
					{:else if item.link.startsWith('/uploads/')}<button type="button" class="link" use:thing={uploadThing(item.label || roleName(item), item.link)} onclick={() => void openUploadAndTell(mediaUrl(item.link), { name: item.label })}><Icon name="file" size={14} />{roleName(item)}</button>
					{:else}<a href={item.link} target="_blank" rel="noopener noreferrer">{roleName(item)}<Icon name="externalLink" size={12} /></a>{/if}
				</li>
			{/each}
		</ul>
	{/if}
	{#if row.checks.length}
		<ul class="checks" aria-label={$_('pflow.rv_checks')}>
			{#each row.checks as check}<li data-result={check.result}><Icon name={MARK[check.result]} size={14} /><span>{check.name}{#if check.note}{' ('}{check.note}{')'}{/if}</span><span class="meta">{$_(`pflow.rv_check_${check.result}`)}</span></li>{/each}
		</ul>
		<p class="meta">{$_('pflow.rv_checks_said', { values: { name: who(row.askedByUserId, row.askedByAi) } })}</p>
	{:else}<p class="meta">{$_('pflow.rv_no_checks')}</p>{/if}
	{#if row.verdicts.length}
		<ol class="said">
			{#each row.verdicts as entry}<li class:past={entry.round !== row.round}><b>{said(entry)}</b> <span class="meta">{day(entry.atMicros)}{#if entry.round !== row.round}{' · '}{$_('pflow.rv_round', { values: { n: entry.round } })}{/if}</span>{#if entry.note}<p>{entry.note}</p>{/if}</li>{/each}
		</ol>
	{/if}
	{#if error}<Notice title={error} />{/if}
	{#if over && words.note}
		<p class="meta">{$_('refused.review_over')}</p>
		<p class="text">{words.note}</p>
	{/if}
	{#if !over}
		<div class="answer">
			<label class="w-label" for="{id}-note">{$_('pflow.rv_your_words')}</label>
			<textarea id="{id}-note" class="w-field" class:written={!!words.note} rows="1" maxlength="4000" readonly={saving} bind:value={words.note} aria-invalid={missing} aria-describedby={missing ? `${id}-missing` : undefined} oninput={() => { missing = false; onbusy(!!words.note.trim()); }}></textarea>
			{#if missing}<p id="{id}-missing" class="missing" role="alert">{$_('pflow.rv_say_what')}</p>{/if}
			{#if draft.written && wasRound !== row.round}<p class="meta">{$_('drafts.other_round')}</p>{/if}
			<div class="actions">
				{#if mayJudge}
					{#if row.state !== 'approved'}<button type="button" class="w-btn w-btn--sm w-btn--primary" disabled={saving} aria-label={$_('pflow.rv_approve_aria', { values: { title: row.title } })} onclick={() => say('approve')}>{$_('pflow.rv_approve')}</button>{/if}
					<button type="button" class="w-btn w-btn--sm" disabled={saving} aria-label={$_('pflow.rv_changes_aria', { values: { title: row.title } })} onclick={() => say('request_changes')}>{$_('pflow.rv_changes')}</button>
				{/if}
				<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={saving} onclick={() => say('comment')}>{$_('pflow.rv_comment')}</button>
				{#if mayJudge}
					<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={saving} onclick={() => onagain(row)}>{$_('pflow.rv_again')}</button>
					<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={saving} onclick={() => void run(() => withdrawReview(channelId, row))}>{$_('pflow.rv_withdraw')}</button>
				{/if}
				{#if draft.written}<DraftNote kept={draft.kept} />{/if}
			</div>
		</div>
	{:else if mayJudge}<div class="actions"><button type="button" class="w-btn w-btn--sm" onclick={() => onagain(row)}>{$_('pflow.rv_again')}</button></div>{/if}
</article>

<style>
	.review { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 16px 0 20px; border-bottom: var(--w-bw) solid var(--w-line); }
	.review p, h4 { margin: 0; overflow-wrap: anywhere; }
	.state { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--w-mute); font: var(--w-t-micro); }
	.state > span + span::before, .state > .w-dot + span::before { content: '· '; }
	h4 { color: var(--w-text); font: var(--w-t-heading); }
	.meta { color: var(--w-mute); font: var(--w-t-micro); }
	.text, .said p { color: var(--w-text); font: var(--w-t-small); white-space: pre-wrap; }
	.pair { height: min(26rem, 60vh); margin: 6px 0; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-sm); overflow: hidden; }
	.pictures { display: grid; grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr)); gap: 8px; margin: 6px 0; }
	.pictures button { aspect-ratio: 4 / 3; padding: 0; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-sm); background: var(--w-sink); overflow: hidden; cursor: zoom-in; }
	.pictures img { width: 100%; height: 100%; object-fit: contain; }
	ul, ol { display: grid; gap: 4px; margin: 2px 0; padding: 0; list-style: none; font: var(--w-t-small); }
	.items li { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
	.link, .items a { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: none; color: var(--w-text); font: inherit; text-align: start; text-decoration: underline; text-decoration-color: var(--w-line-strong); text-underline-offset: 3px; overflow-wrap: anywhere; cursor: pointer; }
	:is(.link, .items a, .pictures button):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; border-radius: var(--radius-sm); }
	.checks li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; }
	.checks li > :global(svg) { flex: none; align-self: center; color: var(--w-mute); }
	.checks li[data-result='passed'] > :global(svg) { color: var(--w-ok); }
	.checks li[data-result='failed'] > :global(svg) { color: var(--w-danger); }
	.said { gap: 8px; margin: 6px 0; padding-inline-start: 12px; border-inline-start: 2px solid var(--w-line); }
	.said b { font-weight: 500; }
	.past { color: var(--w-mute); }
	.past p { color: inherit; }
	.answer { display: flex; flex-direction: column; max-width: 40rem; margin-top: 6px; }
	textarea.w-field { font: var(--w-t-ui); min-height: 38px; }
	textarea.w-field.written { min-height: 76px; }
	.missing { margin-top: 4px; color: var(--w-danger); font: var(--w-t-small); }
	.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
</style>
