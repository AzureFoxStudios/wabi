<!-- What this project decided and why. Ideas are listed apart from what was agreed. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { isGuestAccount } from '$lib/guestAccount';
	import { currentUser } from '$lib/presenceIdentity';
	import { watchRoom, type RoomWatch } from '$lib/roomChanges';
	import { fetchDecisions, fetchMembers, WorkflowError, type Decision } from '$lib/business/projectWorkflow';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import DecisionForm from './DecisionForm.svelte';
	import { begunOn } from '$lib/business/projectDrafts.svelte';
	import DecisionRow from './DecisionRow.svelte';

	/** `wanted` is the draft somebody wants to go on with. */
	let { channelId, wanted = '', onOpenCard }: { channelId: string; wanted?: string; onOpenCard: (taskId: string) => void } = $props();
	type Show = 'approved' | 'suggested' | 'past';
	let rows = $state<Decision[]>([]);
	let names = $state<Record<number, string>>({});
	let loading = $state(true);
	let error = $state('');
	let show = $state<Show>('approved');
	let search = $state('');
	let writing = $state(false);
	let replacing = $state<Decision | null>(null);
	let live: RoomWatch | undefined;

	const mayDecide = $derived(!!$currentUser && !isGuestAccount($currentUser));
	const nameOf = (id: number | null) => (id == null ? '' : names[id] ?? $_('project_schedule.member_id', { values: { id } }));
	const shows = (row: Decision, what: Show) => (what === 'past' ? row.state === 'declined' || row.state === 'replaced' : row.state === what);
	const count = (what: Show) => rows.filter((row) => shows(row, what)).length;
	const shown = $derived.by(() => {
		const words = search.trim().toLowerCase();
		return rows.filter((row) => shows(row, show) && (!words || `${row.question} ${row.answer} ${row.reason} ${row.source}`.toLowerCase().includes(words)));
	});

	async function load(quiet = false): Promise<void> {
		try {
			const [decisions, members] = await Promise.all([fetchDecisions(channelId), fetchMembers(channelId).catch(() => null)]);
			rows = decisions;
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
		const begun = begunOn(channelId, wanted).filter((place) => place.startsWith('decision:') && !place.startsWith('decision:card:'));
		writing = mayDecide && begun.includes('decision:new');
		void load().then(() => {
			if (!count('approved') && count('suggested')) show = 'suggested';
			const changed = !writing && mayDecide && !replacing ? rows.find((row) => begun.includes(`decision:${row.decisionId}`)) : null;
			if (!changed) return;
			replacing = changed;
			show = (['approved', 'suggested', 'past'] as const).find((what) => shows(changed, what)) ?? show;
		});
		live = watchRoom({ kind: 'tasks', channelId: () => channelId, busy: () => writing || !!replacing, look: () => load(true) });
		return () => live?.stop();
	});
	function closeForm(): void { writing = false; replacing = null; live?.settled(); }
	function saved(row: Decision): void { closeForm(); show = row.state === 'suggested' ? 'suggested' : 'approved'; void load(true); }
</script>

<section class="decisions" aria-label={$_('pflow.decisions')}>
	<LoadLine active={loading} label={$_('pflow.loading')} class="decisions-load" />
	<div class="column">
		<header>
			<div><h2>{$_('pflow.decisions')}</h2><p>{$_('pflow.decisions_hint')}</p></div>
			{#if mayDecide && !writing}<button type="button" class="w-btn w-btn--primary" onclick={() => { replacing = null; writing = true; }}><Icon name="plus" size={16} />{$_('pflow.new')}</button>{/if}
		</header>
		{#if writing}<DecisionForm {channelId} onsaved={saved} oncancel={closeForm} />{/if}
		{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} />
		{:else if !loading}
			<div class="tools">
				<Segmented mode="pressed" label={$_('pflow.show')} bind:value={show} options={[
					{ value: 'approved', label: `${$_('pflow.state_approved')} ${count('approved')}` },
					{ value: 'suggested', label: `${$_('pflow.state_suggested')} ${count('suggested')}` },
					{ value: 'past', label: `${$_('pflow.past')} ${count('past')}` }
				]} />
				{#if rows.length > 5}<div class="w-field w-field--chrome find"><Icon name="search" size={16} /><input bind:value={search} aria-label={$_('pflow.find')} placeholder={$_('pflow.find')} /></div>{/if}
			</div>
			{#each shown as row (row.decisionId)}
				<DecisionRow {channelId} {row} {nameOf} {mayDecide} cardTitle={row.taskId ? $_('pflow.open_card') : null} {onOpenCard} onchanged={() => void load(true)} onreplace={(old) => { writing = false; replacing = old; }} />
				{#if replacing?.decisionId === row.decisionId}<DecisionForm {channelId} replaces={row} onsaved={saved} oncancel={closeForm} />{/if}
			{:else}
				{#if search.trim()}<p class="none">{$_('pflow.no_match')}</p>
				{:else if show === 'approved'}<EmptyState icon="checkCircle" as="h3" title={$_('pflow.none_agreed')} text={$_('pflow.none_agreed_text')} />
				{:else}<p class="none">{$_(show === 'suggested' ? 'pflow.none_suggested' : 'pflow.none_past')}</p>{/if}
			{/each}
		{/if}
	</div>
</section>

<style>
	.decisions { position: relative; box-sizing: border-box; min-width: 0; overflow-y: auto; padding: 0 var(--w-gutter) 40px; color: var(--w-text); }
	.decisions > :global(.decisions-load) { position: absolute; inset: 0 0 auto; }
	.column { max-width: 56rem; margin-inline: auto; }
	h2 { margin: 0 0 4px; font: var(--w-t-title); }
	header > div { flex: 1 1 22rem; min-width: 0; }
	header { border-bottom: var(--w-bw) solid var(--w-line-strong); margin-bottom: 14px; }
	header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 24px; min-height: 52px; padding: 20px 0 16px; }
	header p, .none { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.none { padding: 16px 0; }
	.tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding: 4px 0 8px; }
	.find { flex: 1 1 12rem; gap: 8px; max-width: 20rem; color: var(--w-faint); }
</style>
