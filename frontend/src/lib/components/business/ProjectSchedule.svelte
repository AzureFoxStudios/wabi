<script lang="ts">
	import { _ } from '$lib/i18n';
	/**
	 * The project's cards laid out by day: an itinerary you can read at a glance and copy as plain text.
	 * It reads the same shared cards as the board (due date, owner, status); there is no second copy of the data.
	 * Cards carry a due date, not a time of day, so times belong in the card title or in a wiki schedule table.
	 */
	import { onMount } from 'svelte';
	import { getAuthToken } from '$lib/authSession';
	import { fetchChannel } from '$lib/api/channelAccess';
	import { getServerUrl } from '$lib/serverUrl';
	import { copyToClipboard } from '$lib/shareToChannel';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';

	import ProjectColors from './ProjectColors.svelte';
	import { defaultLens, throughLens, groupKey, ink } from '$lib/business/projectColors';
	let { channelId, onOpenCard }: { channelId: string; onOpenCard: (id: string) => void } = $props();
	let lens = $state(defaultLens());
	type Item = { taskId: string; title: string; status: string; priority: string; dueDateMillis: number | null; assigneeUserId: number | null; isArchived: boolean };
	let items = $state<Item[]>([]);
	let members = $state<Record<number, string>>({});
	let loading = $state(true);
	let error = $state('');
	let notice = $state('');

	const STATUS: Record<string, string> = { ideas: $_('project_schedule.idea'), todo: $_('project_schedule.to_do'), in_progress: $_('project_schedule.in_progress'), done: $_('project_schedule.done'), scrapped: $_('project_schedule.set_aside') };
	const base = $derived(`${getServerUrl()}/api/projects/${encodeURIComponent(channelId)}`);
	const headers = () => { const token = getAuthToken(); return token ? { Authorization: `Bearer ${token}` } : {}; };

	async function load(): Promise<void> {
		loading = true;
		try {
			const [tasksResponse, membersResponse] = await Promise.all([
				fetchChannel(channelId, `${base}/tasks`, { headers: headers() }),
				fetchChannel(channelId, `${base}/members`, { headers: headers() }).catch(() => null)
			]);
			if (!tasksResponse.ok) throw new Error(tasksResponse.status === 403 ? $_('project_schedule.access_removed') : $_('project_schedule.load_failed', { values: { status: tasksResponse.status } }));
			const data = await tasksResponse.json();
			items = (Array.isArray(data.tasks) ? data.tasks : []).filter((task: Item) => !task.isArchived && task.status !== 'scrapped');
			if (membersResponse?.ok) {
				const list = (await membersResponse.json()).members;
				members = Object.fromEntries((Array.isArray(list) ? list : []).map((member: { id: number; name: string }) => [member.id, member.name]));
			}
			error = '';
		} catch (cause) { error = cause instanceof Error ? cause.message : $_('project_schedule.load_failed_generic'); }
		finally { loading = false; }
	}
	onMount(() => { void load(); });

	const dayKey = (millis: number) => { const d = new Date(millis); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
	const todayKey = $derived(dayKey(Date.now()));
	const groups = $derived.by(() => {
		const dated = items.filter((item) => item.dueDateMillis != null).sort((a, b) => a.dueDateMillis! - b.dueDateMillis!);
		const byDay = new Map<string, Item[]>();
		for (const item of dated) byDay.set(dayKey(item.dueDateMillis!), [...(byDay.get(dayKey(item.dueDateMillis!)) ?? []), item]);
		const out = [...byDay.entries()].map(([key, rows]) => ({
			key, rows, overdue: key < todayKey, today: key === todayKey,
			label: new Date(rows[0].dueDateMillis!).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
		}));
		const undated = items.filter((item) => item.dueDateMillis == null);
		if (undated.length) out.push({ key: 'none', rows: undated, overdue: false, today: false, label: $_('project_schedule.no_date') });
		return out.map(group => ({ ...group, rows: throughLens(group.rows, lens) })).filter(group => group.rows.length);

	});
	const who = (id: number | null) => (id == null ? '' : members[id] ?? $_('project_schedule.member_id', { values: { id } }));

	async function copyText(): Promise<void> {
		const text = groups.map((group) => `${group.label}\n${group.rows.map((row) => `  - ${row.title}${row.assigneeUserId != null ? ` (${who(row.assigneeUserId)})` : ''} [${STATUS[row.status] ?? row.status}]`).join('\n')}`).join('\n\n');
		try { await copyToClipboard(text); notice = $_('project_schedule.copied'); } catch { notice = $_('project_schedule.copy_failed'); }
		setTimeout(() => { notice = ''; }, 3000);
	}
</script>

<section class="schedule" aria-label={$_('project_schedule.aria_label')}>
	<LoadLine active={loading} label={$_('project_schedule.loading')} class="schedule-load" />
	<header>
		<div><h2>{$_('project_schedule.heading')}</h2><p>{$_('project_schedule.hint')}</p></div>
		<div class="actions">
			{#if notice}<span class="notice" role="status">{notice}</span>{/if}
			<button type="button" class="w-btn w-btn--quiet" onclick={copyText} disabled={loading || !!error || !groups.length}><Icon name="copy" size={16} />{$_('project_schedule.copy_as_text')}</button>
			<Tooltip text={$_('network_health.refresh')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('network_health.refresh')} onclick={() => void load()} disabled={loading}><Icon name="refresh" /></button></Tooltip>
		</div>
	</header>
	{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} />
	{:else if !items.length}{#if !loading}<EmptyState icon="calendarCheck" as="h3" title={$_('project_schedule.empty_title')} text={$_('project_schedule.empty')} />{/if}
	{:else}
		<ProjectColors {items} bind:lens {who} />
		{#each groups as group (group.key)}
			<section class="day">
				<h3>
					{#if group.today}<strong>{$_('project_schedule.today')}</strong>
					{:else if group.overdue && group.rows.some(row => row.status !== 'done')}<strong class="late">{$_('project_schedule.overdue')}</strong>{/if}
					{group.label}
				</h3>
				<div>
					{#each group.rows as row (row.taskId)}
						<button type="button" class="entry" class:done={row.status === 'done'} onclick={() => onOpenCard(row.taskId)}>
							<i style:background={ink(lens.mode, groupKey(row, lens.mode))}></i>
							<span class="title">{row.title}</span>
							<span>{who(row.assigneeUserId) || $_('kan.opt_unassigned')}</span>
							<span class:urgent={row.priority === 'urgent'}>{$_(`kan.pri_${row.priority}`)}</span>
							<span>{STATUS[row.status] ?? row.status}</span>
							<Icon name="arrowRight" size={14} />
						</button>
					{/each}
				</div>
			</section>
		{:else}<p role="status">{$_('pflow.no_group')}</p>{/each}
	{/if}
</section>

<style>
	.schedule { position: relative; box-sizing: border-box; min-width: 0; overflow-y: auto; padding: 0 var(--w-gutter) 32px; color: var(--w-text); }
	.schedule > :global(.schedule-load) { position: absolute; inset: 0 0 auto; }
	header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 24px; min-height: 52px; padding: 10px 0; box-sizing: border-box; }
	header p { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.actions { display: flex; align-items: center; gap: 4px; margin-inline-start: auto; }
	.notice { margin-inline-end: 8px; color: var(--w-mute); font: var(--w-t-small); }
	.schedule { container: agenda / inline-size; }
	h2, h3 { margin: 0; font: var(--w-t-heading); }
	h2 { font: var(--w-t-title); margin-bottom: 4px; }
	h3 { padding: 14px 0 6px; }
	h3 strong { display: block; color: var(--w-accent); font: var(--w-t-kicker); text-transform: uppercase; letter-spacing: .08em; }
	.day { display: grid; grid-template-columns: minmax(0, 1fr); border-bottom: var(--w-bw) solid var(--w-line-strong); }
	.entry { display: grid; align-items: center; width: 100%; text-align: start; min-height: 50px; padding: 10px 6px; gap: 4px 10px; grid-template-columns: 8px minmax(0, 1fr) auto auto 14px; border: 0; border-radius: 0; background: none; font: var(--w-t-small); color: var(--w-mute); overflow-wrap: anywhere; cursor: pointer; }
	.entry + .entry { border-top: var(--w-bw) solid var(--w-line); }
	.entry:hover { background: var(--w-raise); }
	.entry:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.entry i { width: 7px; height: 7px; border-radius: 50%; grid-row: 1; }
	.title { color: var(--w-text); font: var(--w-t-label); }
	.done .title { color: var(--w-mute); }
	.urgent, .late { color: var(--w-danger); }
	@container agenda (min-width: 50rem) {
		.day { grid-template-columns: minmax(9rem, 19%) minmax(0,1fr); gap: 14px; }
		.entry { grid-template-columns: 8px minmax(0,2fr) minmax(0,1fr) minmax(0,.65fr) minmax(0,.8fr) 14px; }
	}
	@container agenda (max-width: 49.999rem) {
		.title { grid-column: 2 / 5; }
		.entry :global(svg) { grid-column: 5; grid-row: 1; }
		.entry span:nth-child(3) { grid-column: 2; }
		.actions { flex-wrap: wrap; margin: 0; }
	}
</style>
