<!-- The work of a project that waits for a look, and what became of it. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { isGuestAccount } from '$lib/guestAccount';
	import { currentUser } from '$lib/presenceIdentity';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { fetchMembers, WorkflowError } from '$lib/business/projectWorkflow';
	import { fetchReviews, type Review } from '$lib/business/projectReviews';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import ReviewForm from './ReviewForm.svelte';
	import { begunOn } from '$lib/business/projectDrafts.svelte';
	import ReviewRow from './ReviewRow.svelte';

	/** `wanted` is the draft somebody wants to go on with. */
	let { channelId, wanted = '', onOpenCard }: { channelId: string; wanted?: string; onOpenCard: (taskId: string) => void } = $props();
	let rows = $state<Review[]>([]);
	let names = $state<Record<number, string>>({});
	let loading = $state(true);
	let error = $state('');
	let show = $state<Review['state']>('open');
	/** `''` for new work, an id for work that comes back, `null` while nobody fills in the form. */
	let form = $state<string | null>(null);
	const writing = new Set<string>();
	let live: RoomWatch | undefined;

	const mayJudge = $derived(!!$currentUser && !isGuestAccount($currentUser));
	const nameOf = (id: number | null) => (id == null ? '' : names[id] ?? $_('project_schedule.member_id', { values: { id } }));
	const STATES = ['open', 'changes_requested', 'approved', 'withdrawn'] as const;
	const shown = $derived(rows.filter((row) => row.state === show));

	async function load(quiet = false): Promise<void> {
		try {
			const [reviews, members] = await Promise.all([fetchReviews(channelId), fetchMembers(channelId).catch(() => null)]);
			rows = reviews;
			if (members) names = Object.fromEntries(members.map((member) => [member.id, member.name]));
			error = '';
		} catch (cause) {
			const refused = cause instanceof WorkflowError && [401, 403].includes(cause.status);
			if (quiet && !refused) return;
			rows = [];
			error = refused ? $_('project_schedule.access_removed') : $_('pflow.load_failed');
		} finally { loading = false; }
	}
	onMount(() => {
		// What was begun here before is open again.
		const begun = begunOn(channelId, wanted);
		if (begun.includes('review:new')) form = '';
		void load().then(() => {
			const commented = rows.find((row) => wanted === `verdict:${row.reviewId}`);
			if (commented) show = commented.state;
			const changed = form === null && mayJudge ? rows.find((row) => begun.includes(`review:${row.reviewId}`)) : null;
			if (!changed) return;
			form = changed.reviewId;
			show = changed.state;
		});
		live = watchRoom({ kind: 'tasks', channelId: () => channelId, busy: () => form !== null || writing.size > 0, look: () => load(true) });
		return () => live?.stop();
	});
	function busy(id: string, now: boolean): void {
		if (now) writing.add(id); else if (writing.delete(id)) live?.settled();
	}
	function closeForm(): void { form = null; live?.settled(); }
	function saved(row: Review): void { closeForm(); show = row.state; void load(true); }
</script>

<section class="reviews" aria-label={$_('pflow.reviews')}>
	<LoadLine active={loading} label={$_('pflow.loading')} class="reviews-load" />
	<div class="column">
		<header>
			<div><h2>{$_('pflow.reviews')}</h2><p>{$_('pflow.rv_hint')}</p></div>
			{#if form !== ''}<button type="button" class="w-btn w-btn--primary" onclick={() => (form = '')}><Icon name="plus" size={16} />{$_('pflow.rv_new')}</button>{/if}
		</header>
		{#if form === ''}<ReviewForm {channelId} onsaved={saved} oncancel={closeForm} />{/if}
		{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} />
		{:else if !loading}
			<div class="tools"><Segmented mode="pressed" label={$_('pflow.show')} bind:value={show} options={STATES.map((value) => ({ value, label: `${$_(value === 'withdrawn' ? 'pflow.rv_closed' : `pflow.rv_state_${value}`)} ${rows.filter((row) => row.state === value).length}` }))} /></div>
			{#each shown as row (row.reviewId)}
				{#if form === row.reviewId}<ReviewForm {channelId} again={row} onsaved={saved} oncancel={closeForm} />
				{:else}<ReviewRow {channelId} {row} {nameOf} {mayJudge} {onOpenCard} onchanged={() => void load(true)} onagain={(old) => (form = old.reviewId)} onbusy={(now) => busy(row.reviewId, now)} />{/if}
			{:else}
				{#if show === 'open'}<EmptyState icon="checkCircle" as="h3" title={$_('pflow.rv_none')} text={$_('pflow.rv_none_text')} />
				{:else}<p class="none">{$_('pflow.rv_none_here')}</p>{/if}
			{/each}
		{/if}
	</div>
</section>

<style>
	.reviews { position: relative; box-sizing: border-box; min-width: 0; overflow-y: auto; padding: 0 var(--w-gutter) 40px; color: var(--w-text); }
	.reviews > :global(.reviews-load) { position: absolute; inset: 0 0 auto; }
	.column { max-width: 56rem; margin-inline: auto; }
	h2 { margin: 0 0 4px; font: var(--w-t-title); }
	header > div { flex: 1 1 22rem; min-width: 0; }
	header { border-bottom: var(--w-bw) solid var(--w-line-strong); margin-bottom: 14px; }
	header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 24px; min-height: 52px; padding: 20px 0 16px; }
	header p, .none { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.none { padding: 16px 0; }
	.tools { max-width: 100%; padding: 4px 0 8px; overflow-x: auto; }
</style>
