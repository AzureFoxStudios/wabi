<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { channels, currentUser } from '$lib/socket';
	import { caseActionScopeKey, liftedMessage } from './timeoutScope';
	import { caseControlsShown, caseOpenToViewer } from '$lib/reportHandling';
	import OwnReportCase from './OwnReportCase.svelte';
	import { onServerEvent } from '$lib/policySwitches';
	import { caseActionChoices, flaggedKeys, reportRoomLabel, type CaseActionKind } from '$lib/moderationCase';

	type ReportStatus = 'open' | 'reviewing' | 'resolved' | 'dismissed';
	type StaffComment = { id: string; authorUserId: number; authorUsername: string; body: string; createdAt: string };
	type CaseAction = { id: string; kind: CaseActionKind; actorUsername: string; targetUserId: number; reason: string; createdAt: string; expiresAt: string | null; outcome: string };
	type Report = {
		id: string; source: string; channelId: string; messageId: string; messageSnapshot: string;
		messageWasDeleted: boolean; evidenceDeletedAt?: string | null; evidenceExpiresAt?: string | null; authorUserId: number; authorUsername: string;
		reporterUserId: number; reporterUsername: string; reason: string; comment: string | null;
		createdAt: string; status: ReportStatus; assignedToUserId: number | null; assignedToUsername: string | null;
		resolution: string | null; staffComments: StaffComment[]; actions?: CaseAction[];
		/** Set by a server that lists a report about the reader's own message; this one leaves it out. */
		aboutYou?: boolean;
	};

	let reports: Report[] = $state([]);
	/** What the server says of this person; not known from an older server. */
	let mayHandle = $state<boolean | undefined>();
	let loading = $state(true);
	let error = $state('');
	let notice = $state('');
	let busy = $state<string | null>(null);
	let commentDrafts: Record<string, string> = $state({});
	let expanded: Record<string, boolean> = $state({});
	let actionOpen: Record<string, boolean> = $state({});
	let actionKind: Record<string, CaseActionKind> = $state({});
	let actionReason: Record<string, string> = $state({});
	let actionMinutes: Record<string, number> = $state({});
	let confirmRedaction: Record<string, boolean> = $state({});
	const canRemoveEvidence = $derived($currentUser?.highestRole?.toLowerCase() === 'owner');

	const choicesFor = (report: { channelId: string }) => caseActionChoices($currentUser?.highestRole, report.channelId, $channels);
	const chosenKind = (report: { id: string; channelId: string }) => actionKind[report.id] ?? choicesFor(report)[0]?.kind;

	const openCount = $derived(reports.filter(r => r.status === 'open').length);
	const reviewingCount = $derived(reports.filter(r => r.status === 'reviewing').length);
	const closedCount = $derived(reports.filter(r => r.status === 'resolved' || r.status === 'dismissed').length);

	function token(): string | null { return getAuthToken($activeServerUrl); }
	async function request(path: string, init: RequestInit = {}) {
		const auth = token();
		if (!auth) throw new Error($_('mod.sign_in_again'));
		const response = await fetch(`${$activeServerUrl}/api/server-center${path}`, {
			...init,
			headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
			credentials: 'include'
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || $_('mod.request_failed', { values: { status: response.status } }));
		return data;
	}

	/** Only the newest read counts: an older one may still say who handled reports before a change. */
	let newest = 0;
	async function refresh() {
		const mine = ++newest;
		loading = true; error = '';
		try {
			const answer = await request('/reports');
			if (mine !== newest) return;
			reports = answer.reports ?? [];
			mayHandle = typeof answer.youMayHandleReports === 'boolean' ? answer.youMayHandleReports : undefined;
		}
		catch (cause) { if (mine === newest) error = cause instanceof Error ? cause.message : $_('mod.load_failed'); }
		finally { if (mine === newest) loading = false; }
	}

	async function setStatus(report: Report, status: ReportStatus, assignToMe = false) {
		busy = report.id; error = '';
		try {
			const data = await request(`/reports/${encodeURIComponent(report.id)}/status`, {
				method: 'PUT', body: JSON.stringify({ status, assignToMe })
			});
			reports = reports.map(item => item.id === report.id ? data.report : item);
		} catch (cause) { error = cause instanceof Error ? cause.message : $_('mod.update_failed'); }
		finally { busy = null; }
	}

	async function addComment(report: Report) {
		const body = (commentDrafts[report.id] ?? '').trim();
		if (!body) return;
		busy = report.id; error = '';
		try {
			await request(`/reports/${encodeURIComponent(report.id)}/comment`, { method: 'POST', body: JSON.stringify({ body }) });
			commentDrafts[report.id] = '';
			await refresh();
			expanded[report.id] = true;
		} catch (cause) { error = cause instanceof Error ? cause.message : $_('mod.comment_failed'); }
		finally { busy = null; }
	}

	async function applyAction(report: Report) {
		const kind = chosenKind(report);
		if (!kind) return;
		busy = report.id; error = ''; notice = '';
		try {
			const answer = await request(`/reports/${encodeURIComponent(report.id)}/action`, {
				method: 'POST',
				body: JSON.stringify({ kind, reason: (actionReason[report.id] ?? '').trim() || report.reason, minutes: actionMinutes[report.id] ?? 10 })
			});
			actionOpen[report.id] = false;
			await refresh();
			const lifted = kind === 'lift_channel_timeout' ? liftedMessage(answer?.liftedCount) : null;
			if (lifted) notice = $_(lifted.key, { values: lifted.values });
		} catch (cause) {
			// The reload shows the case as the server has it now; it clears the notice, so say why last.
			await refresh();
			error = cause instanceof Error ? cause.message : $_('mod.action_failed');
		} finally { busy = null; }
	}

	async function removeEvidence(report: Report) {
		busy = report.id; error = '';
		try {
			await request(`/reports/${encodeURIComponent(report.id)}/evidence`, { method: 'DELETE' });
			confirmRedaction[report.id] = false;
			await refresh();
		} catch (cause) { error = cause instanceof Error ? cause.message : $_('mod.remove_snapshot_failed'); }
		finally { busy = null; }
	}

	function actionLabel(kind: CaseActionKind): string {
		return ({ server_ban: $_('mod.action_server_ban'), channel_ban: $_('mod.action_channel_ban'), channel_timeout: $_('mod.action_channel_timeout'),
			lift_server_ban: $_('mod.action_lift_server_ban'), lift_channel_ban: $_('mod.action_lift_channel_ban'), lift_channel_timeout: $_('mod.action_lift_channel_timeout') })[kind];
	}

	function when(value: string) {
		const time = Date.parse(value);
		return Number.isFinite(time) ? new Date(time).toLocaleString() : value;
	}

	onMount(() => {
		void refresh();
		return onServerEvent('report-handling-updated', () => void refresh());
	});
</script>

<div class="mod-center">
	<section class="sc-hero">
		<div><h2>{$_('mod.heading')}</h2><p>{$_('mod.hero_desc')}</p></div>
		<button type="button" class="refresh w-btn w-btn--sm" onclick={refresh} disabled={loading}>{loading ? $_('mod.refreshing') : $_('yt.refresh')}</button>
	</section>

	<div class="admin-summary-grid summary" aria-label={$_('mod.summary_label')}>
		<div class="admin-summary"><span>{$_('mod.needs_review')}</span><strong class="admin-stat-value">{openCount}</strong></div>
		<div class="admin-summary"><span>{$_('mod.being_handled')}</span><strong class="admin-stat-value">{reviewingCount}</strong></div>
		<div class="admin-summary"><span>{$_('login.wizard.join_closed_label')}</span><strong class="admin-stat-value">{closedCount}</strong></div>
	</div>

	{#if error}<div class="sc-error" role="alert">{error}</div>{/if}
	{#if notice}<p class="sc-note" role="status">{notice}</p>{/if}
	{#if !loading && reports.length === 0}
		<section class="queue-clear"><strong>{$_('mod.queue_clear')}</strong><span>{$_('mod.queue_clear_desc')}</span></section>
	{/if}

	{#if mayHandle === false}<p class="sc-note" data-note="admins-handle">{$_('mod.admins_handle_note')}</p>{/if}

	<div class="queue">
		{#each reports as report (report.id)}
			{@const canHandle = caseControlsShown(report, mayHandle)}
			{#if !caseOpenToViewer(report)}
				<OwnReportCase status={report.status} reason={report.reason} />
			{:else}
			<article class:closed={report.status === 'resolved' || report.status === 'dismissed'}>
				<header>
					<div class="report-title"><span class="status {report.status}">{$_('mod.status_' + report.status)}</span><strong>{report.reason}</strong><span>{reportRoomLabel(report.channelId, $channels, $_)}</span></div>
					<time>{when(report.createdAt)}</time>
				</header>
				<div class="people"><span>{report.source === 'safety_flag' ? $_(flaggedKeys(report.messageId).title) : $_('mod.reported_message')} {$_('mod.by_author')} <strong>@{report.authorUsername}</strong></span><span>{report.source === 'safety_flag' ? $_('mod.safety_rule') : $_('mod.reported_by', { values: { name: report.reporterUsername } })}</span>{#if report.assignedToUsername}<span>{$_('mod.assigned_to', { values: { name: report.assignedToUsername } })}</span>{/if}</div>
				<blockquote>{report.evidenceDeletedAt ? $_('mod.snapshot_removed', { values: { when: when(report.evidenceDeletedAt) } }) : report.source === 'safety_flag' ? $_(flaggedKeys(report.messageId).text) : report.messageSnapshot || $_('mod.no_text')}</blockquote>
				{#if report.evidenceExpiresAt && !report.evidenceDeletedAt}<p class="sc-note">{$_('mod.snapshot_expires', { values: { when: when(report.evidenceExpiresAt) } })}</p>{/if}
				{#if report.messageWasDeleted}<p class="sc-note">{$_('mod.source_deleted')}</p>{/if}
				{#if report.comment}<p class="reporter-comment"><strong>{$_('mod.reporter_note')}</strong> {report.comment}</p>{/if}

				<div class="actions">
					{#if canHandle && report.status === 'open'}<button type="button" class="w-btn w-btn--sm" onclick={() => setStatus(report, 'reviewing', true)} disabled={busy === report.id}>{$_('mod.take_case')}</button>{/if}
					{#if canHandle && report.status !== 'resolved'}<button type="button" class="w-btn w-btn--sm" onclick={() => setStatus(report, 'resolved')} disabled={busy === report.id}>{$_('reader_doc.resolve')}</button>{/if}
					{#if canHandle && report.status !== 'dismissed'}<button type="button" class="w-btn w-btn--sm" onclick={() => setStatus(report, 'dismissed')} disabled={busy === report.id}>{$_('common.dismiss')}</button>{/if}
					<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => expanded[report.id] = !expanded[report.id]}>{expanded[report.id] ? $_('mod.hide_comments') : $_('mod.staff_comments_count', { values: { count: report.staffComments.length } })}</button>
					{#if canHandle}<button type="button" class="w-btn w-btn--sm" onclick={() => actionOpen[report.id] = !actionOpen[report.id]} disabled={busy === report.id || report.authorUserId <= 0}>{actionOpen[report.id] ? $_('mod.cancel_action') : $_('mod.take_action')}</button>{/if}
					{#if canRemoveEvidence && report.messageSnapshot && !report.evidenceDeletedAt}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => confirmRedaction[report.id] = !confirmRedaction[report.id]} disabled={busy === report.id}>{$_('mod.remove_snapshot')}</button>{/if}
				</div>
				{#if confirmRedaction[report.id] && !report.evidenceDeletedAt}<div class="sc-note">{$_('mod.confirm_removal_text')} <button type="button" class="w-btn w-btn--sm" onclick={() => removeEvidence(report)} disabled={busy === report.id}>{$_('mod.confirm_removal')}</button></div>{/if}
				{#if canHandle && actionOpen[report.id] && !choicesFor(report).length}<p class="sc-note">{$_('mod.private_admin_only')}</p>
				{:else if canHandle && actionOpen[report.id]}
					<section class="case-action-form">
						<p>{$_('mod.action_form_desc', { values: { name: report.authorUsername } })}</p>
						<label>{$_('ffxiv.kind_action')}<select class="w-field" bind:value={actionKind[report.id]}>
							{#each choicesFor(report) as choice (choice.kind)}<option value={choice.kind}>{$_(choice.labelKey)}</option>{/each}
						</select></label>
						{#if caseActionScopeKey(chosenKind(report))}<p class="scope-hint">{$_(caseActionScopeKey(chosenKind(report))!)}</p>{/if}
						{#if chosenKind(report) === 'channel_timeout'}<label>{$_('mod.minutes')}<input class="w-field" type="number" min="1" max="10080" bind:value={actionMinutes[report.id]} placeholder="10" /></label>{/if}
						<label>{$_('mod.reason')}<input class="w-field" bind:value={actionReason[report.id]} placeholder={report.reason} maxlength="280" /></label>
						<button type="button" class="w-btn w-btn--sm" onclick={() => applyAction(report)} disabled={busy === report.id}>{$_('mod.apply_action')}</button>
					</section>
				{/if}
				{#if (report.actions ?? []).length > 0}
					<section class="case-history" aria-label={$_('mod.case_actions_label')}>
						<strong>{$_('mod.action_history')}</strong>
						{#each report.actions ?? [] as action (action.id)}
							<div><span>{actionLabel(action.kind)} · {action.outcome} · @{action.actorUsername} · {when(action.createdAt)}</span><small>{action.reason}{action.expiresAt ? $_('mod.expires', { values: { when: when(action.expiresAt) } }) : ''}</small></div>
						{/each}
						{#if report.actions?.some(action => action.outcome === 'pending')}<p class="sc-note">{$_('mod.pending_action')}</p>{/if}
					</section>
				{/if}

				{#if expanded[report.id]}
					<section class="staff-thread">
						<div class="sc-hint staff-note"><strong>{$_('mod.staff_discussion')}</strong>{$_('mod.staff_discussion_desc')}</div>
					{#each report.staffComments as comment (comment.id)}
						<div class="comment"><div><strong>@{comment.authorUsername}</strong><time>{when(comment.createdAt)}</time></div><p>{comment.body}</p></div>
					{/each}
					<div class="comment-box"><textarea class="w-field" bind:value={commentDrafts[report.id]} rows="2" placeholder={$_('mod.add_context')}></textarea><button type="button" class="w-btn w-btn--sm" onclick={() => addComment(report)} disabled={busy === report.id || !(commentDrafts[report.id] ?? '').trim()}>{$_('office.editor.comment')}</button></div>
					</section>
				{/if}
			</article>
			{/if}
		{/each}
	</div>
</div>

<style>
	.mod-center {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		padding-top: 24px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.summary {
		padding-bottom: 24px;
	}
	.queue-clear {
		display: grid;
		gap: 4px;
		padding: 40px 0;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.queue-clear strong {
		font: var(--w-t-heading);
	}
	.queue-clear span {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.queue article {
		display: grid;
		gap: 12px;
		padding: 20px 0;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.queue article.closed {
		opacity: 0.75;
	}
	.queue header {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: 4px 16px;
	}
	.report-title {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 4px 12px;
	}
	.report-title strong {
		font: var(--w-t-label);
	}
	.report-title > span:last-child,
	.people {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	time {
		color: var(--w-faint);
		font: var(--w-t-mono);
	}
	/* A state is a word in mono; only a case still waiting carries the warning colour. */
	.status {
		color: var(--w-text);
		font: var(--w-t-micro);
		letter-spacing: 0.1em;
		text-transform: uppercase;
	}
	.status.open {
		color: var(--w-warn);
	}
	.people {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 16px;
	}
	.people strong {
		color: var(--w-text);
		font-weight: 500;
	}
	blockquote {
		margin: 0;
		padding: 4px 0 4px 16px;
		border-left: 2px solid var(--w-sig);
		font: var(--w-t-read);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.reporter-comment {
		margin: 0;
		color: var(--w-mute);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.staff-thread,
	.case-action-form,
	.case-history {
		display: grid;
		gap: 12px;
		padding: 16px 0 0 16px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.comment div {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 12px;
	}
	.comment strong {
		font: var(--w-t-label);
	}
	.comment p {
		margin: 2px 0 0;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.comment-box {
		display: flex;
		align-items: flex-end;
		gap: 8px;
	}
	.comment-box textarea {
		flex: 1;
		min-width: 0;
		height: auto;
		padding-block: 8px;
		resize: vertical;
	}
	.case-action-form p {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.case-action-form label {
		display: grid;
		gap: 4px;
		max-width: 420px;
		color: var(--w-mute);
		font: var(--w-t-label-sm);
	}
	.case-action-form .w-btn {
		justify-self: start;
	}
	.case-history > strong {
		font: var(--w-t-label);
	}
	.case-history div {
		display: grid;
		gap: 2px;
		font: var(--w-t-small);
	}
	.case-history small {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
</style>
