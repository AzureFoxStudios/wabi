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

	let { channelId }: { channelId: string } = $props();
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
			key, rows, overdue: key < todayKey && rows.some((row) => row.status !== 'done'), today: key === todayKey,
			label: new Date(rows[0].dueDateMillis!).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
		}));
		const undated = items.filter((item) => item.dueDateMillis == null);
		return undated.length ? [...out, { key: 'none', rows: undated, overdue: false, today: false, label: $_('project_schedule.no_date') }] : out;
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
		<p>{$_('project_schedule.hint')}</p>
		<div class="actions">
			{#if notice}<span class="notice" role="status">{notice}</span>{/if}
			<button type="button" class="w-btn w-btn--quiet" onclick={copyText} disabled={!groups.length}><Icon name="copy" size={16} />{$_('project_schedule.copy_as_text')}</button>
			<Tooltip text={$_('network_health.refresh')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('network_health.refresh')} onclick={() => void load()} disabled={loading}><Icon name="refresh" /></button></Tooltip>
		</div>
	</header>
	{#if error}<Notice title={error} onretry={() => void load()} retryLabel={$_('common.retry')} />
	{:else if !groups.length}{#if !loading}<EmptyState icon="calendarCheck" as="h3" title={$_('project_schedule.empty_title')} text={$_('project_schedule.empty')} />{/if}
	{:else}
		<div class="table-scroll"><table>
			<thead><tr><th>{$_('project_schedule.th_day')}</th><th>{$_('project_schedule.th_what')}</th><th>{$_('project_schedule.th_who')}</th><th>{$_('project_schedule.th_status')}</th></tr></thead>
			<tbody>
				{#each groups as group (group.key)}
					{#each group.rows as row, index (row.taskId)}
						<tr class:done={row.status === 'done'} class:overdue={group.overdue && row.status !== 'done'}>
							<td class="day">{#if index === 0}<span class:today={group.today}>{group.label}</span>{#if group.today}<em>{$_('project_schedule.today')}</em>{:else if group.overdue}<em class="late">{$_('project_schedule.overdue')}</em>{/if}{/if}</td>
							<td class="what">{row.title}</td>
							<td class="who">{who(row.assigneeUserId)}</td>
							<td class="state">{STATUS[row.status] ?? row.status}</td>
						</tr>
					{/each}
				{/each}
			</tbody>
		</table></div>
	{/if}
</section>

<style>
	.schedule { position: relative; box-sizing: border-box; min-width: 0; overflow-y: auto; padding: 0 var(--w-gutter) 32px; color: var(--w-text); }
	.schedule > :global(.schedule-load) { position: absolute; inset: 0 0 auto; }
	header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 24px; min-height: 52px; padding: 10px 0; box-sizing: border-box; }
	header p { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.actions { display: flex; align-items: center; gap: 4px; margin-inline-start: auto; }
	.notice { margin-inline-end: 8px; color: var(--w-mute); font: var(--w-t-small); }
	.table-scroll { overflow-x: auto; }
	table { width: 100%; border-collapse: collapse; }
	th { padding: 0 16px 8px 0; border-bottom: var(--w-bw) solid var(--w-line-strong); color: var(--w-faint); font: var(--w-t-kicker); letter-spacing: 0.12em; text-align: start; text-transform: uppercase; }
	td { padding: 10px 16px 10px 0; border-bottom: var(--w-bw) solid var(--w-line); font: var(--w-t-ui); vertical-align: baseline; }
	.day { width: 1%; min-width: 7rem; color: var(--w-mute); font: var(--w-t-mono); font-variant-numeric: tabular-nums; white-space: nowrap; }
	.day em { display: block; margin-top: 2px; color: var(--w-faint); font: var(--w-t-micro); }
	.day em.late { color: var(--w-danger); }
	.day .today { color: var(--w-text); }
	.what { overflow-wrap: anywhere; }
	.who, .state { width: 1%; color: var(--w-mute); font: var(--w-t-small); white-space: nowrap; }
	tr.done .what { color: var(--w-mute); text-decoration: line-through; text-decoration-color: var(--w-line-strong); }
	tr.overdue .what { color: var(--w-text); }
	/* A day's own cards share its rule: only the last row of the day draws one across the date. */
	tr:has(+ tr .day:empty) .day { border-bottom-color: transparent; }
</style>
