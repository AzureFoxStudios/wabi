<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onDestroy, onMount, untrack } from 'svelte';
	import { opensWhen } from '$lib/actions/opensWhen';
	import { getAuthToken, getStoredDbUserId, authSessionGeneration } from '$lib/authSession';
	import { getApiBase } from '$lib/api/utils';
	import { parseLoreChannelId } from '$lib/api/lore';
	import { confirmAction } from '$lib/confirm';
	import { LocalWorkspace, desktopAvailable, type FolderElsewhere, type LocalSnapshot } from '$lib/loreLocalWorkspace';
	import { madeElsewhere } from '$lib/aiConnections';
	import { type Change, type Stage } from '$lib/loreLocalChanges';
	import { LocalDetection, type DetectionStatus } from '$lib/loreLocalDetection';

	let { channelId, projectName, serverUrl, accountId, onCounts, pullRequest = 0, onView, canCommit = false, mayPublish = true }: { mayPublish?: boolean; channelId: string; projectName: string; serverUrl: string; accountId: string; onCounts?: (value: { outgoing: number; incoming: number; conflicts: number }) => void; pullRequest?: number; onView?: (path: string) => void; canCommit?: boolean } = $props();
	let workspace = $state<LocalWorkspace | null>(null);
	let snapshot = $state<LocalSnapshot | null>(null);
	let staged = $state<Record<string, Stage>>({});
	let busy = $state(false);
	let progress = $state<{ verb: 'downloading' | 'publishing'; done: number; total: number } | null>(null);
	let error = $state('');
	let status = $state('');
	let summary = $state('');
	let lastChecked = $state('');
	let alive = true;
	let generation = $state<number | null>(null);
	let native = $state(false);
	let detectionStatus = $state<DetectionStatus>({ checking: false, paused: false, warning: '' });
	let detector: LocalDetection | null = null;
	let numericId = $derived(parseLoreChannelId(channelId));
	let restoring = $state(false);
	/** A folder that is linked to this project at another address, while its question is open. */
	let elsewhere = $state.raw<FolderElsewhere | null>(null);
	let places = $derived(elsewhere ? addresses(elsewhere) : { at: '', here: '' });

	onMount(() => {
		generation = authSessionGeneration(serverUrl); native = desktopAvailable();
		if (native) void perform(restore, false);
		const nudge = () => { if (document.visibilityState !== 'hidden') detector?.nudge(); };
		window.addEventListener('focus', nudge);
		window.addEventListener('online', nudge);
		document.addEventListener('visibilitychange', nudge);
		return () => {
			window.removeEventListener('focus', nudge);
			window.removeEventListener('online', nudge);
			document.removeEventListener('visibilitychange', nudge);
		};
	});
	const active = () => alive && generation !== null && getApiBase().replace(/\/+$/, '') === serverUrl.replace(/\/+$/, '')
		&& authSessionGeneration(serverUrl) === generation && String(getStoredDbUserId(serverUrl) ?? '') === accountId;
	onDestroy(() => { alive = false; void elsewhere?.leave().catch(() => {}); void detector?.dispose().catch(() => {}); });
	let outgoing = $derived(snapshot?.changes.filter((c) => ['added', 'modified', 'deleted'].includes(c.kind)) ?? []);
	let incoming = $derived(snapshot?.changes.filter((c) => c.kind === 'incoming') ?? []);
	let conflicts = $derived(snapshot?.changes.filter((c) => c.kind === 'conflict') ?? []);
	// Everything changed here goes out unless it is unticked.
	let held = $state<Record<string, true>>({});
	let chosen = $derived((snapshot?.changes ?? []).filter((c) => ['added', 'modified', 'deleted'].includes(c.kind) && !held[c.path]));
	let stagedCount = $derived(chosen.length);
	$effect(() => { onCounts?.({ outgoing: outgoing.length, incoming: incoming.length, conflicts: conflicts.length }); });
	let canPublish = $derived(mayPublish && !!snapshot?.online && !snapshot.readOnly && !snapshot.reviewRequired && stagedCount > 0 && !!summary.trim());
	let canStage = $derived(mayPublish && !busy && !snapshot?.readOnly && !snapshot?.reviewRequired);
	// A folder that has never matched the server and only has files to receive: the first download.
	let firstDownload = $derived(!!workspace && incoming.length > 0 && outgoing.length === 0 && conflicts.length === 0
		&& Object.keys(workspace.state.baselines).length === 0);
	let upToDate = $derived(!!snapshot && !outgoing.length && !incoming.length && !conflicts.length);
	let incomingBytes = $derived(incoming.reduce((sum, c) => sum + (c.remoteEtag === null ? 0 : c.size), 0));
	// One primary action per view: what the person most likely wants next.
	let primary = $derived<'publish' | 'updates'>(stagedCount > 0 || !incoming.length ? 'publish' : 'updates');

	function token(): string {
		if (!active()) throw new Error($_('lore_local.err_account_changed'));
		const value = getAuthToken(serverUrl);
		if (!value) throw new Error($_('lore_local.err_sign_in'));
		return value;
	}
	function reflect() { if (active() && workspace) { staged = { ...workspace.state.staged }; snapshot = workspace.snapshot; } }
	function stamp() { lastChecked = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
	function startDetection(target: LocalWorkspace) {
		detectionStatus = { checking: false, paused: false, warning: '' };
		detector = new LocalDetection({
			active: () => active() && workspace === target,
			visible: () => document.visibilityState !== 'hidden',
			probe: () => target.probeChanges(),
			compare: async (scanLocal) => {
				const result = await target.detect(token(), scanLocal);
				if (!active() || workspace !== target) return;
				reflect(); stamp();
				if (!result.online) throw new Error(result.notice);
			},
			release: () => target.stopWatching(),
			status: (value) => { if (active() && workspace === target) detectionStatus = value; }
		});
		detector.start();
	}
	async function perform(action: () => Promise<void>, serialize = true) {
		if (busy) return;
		busy = true; error = ''; status = '';
		try { if (serialize && detector) await detector.runManual(action); else await action(); }
		catch (e) { if (alive) error = e instanceof Error ? e.message : String(e); }
		finally { if (alive) { reflect(); busy = false; progress = null; } }
	}
	async function refresh() {
		if (!workspace) return;
		await workspace.refresh(token()); reflect(); stamp();
	}
	async function connect() {
		if (!numericId) throw new Error($_('lore_local.err_select_channel'));
		token();
		// Do not dispose from inside its own manual queue: wait for the old watcher first.
		const previous = detector; detector = null;
		await previous?.dispose();
		try {
			const selected = await LocalWorkspace.connect(serverUrl, numericId, accountId, active, token);
			if (!selected) return;
			if (selected instanceof LocalWorkspace) return await begin(selected);
			if (selected.verdict !== 'other') { elsewhere = selected; return; }
			await selected.leave();
			throw new Error($_('lore_local.elsewhere_other', { values: { folder: selected.folder, ...addresses(selected) } }));
		} finally { if (workspace && active()) startDetection(workspace); }
	}
	async function begin(selected: LocalWorkspace) {
		workspace = selected; snapshot = null; staged = {}; lastChecked = ''; summary = '';
		await selected.save();
		await refresh();
	}
	function addresses(found: FolderElsewhere) {
		return madeElsewhere(found.linkedAt, serverUrl) ?? { at: found.linkedAt, here: serverUrl };
	}
	async function goOnHere() {
		const asked = elsewhere;
		if (!asked) return;
		const previous = detector; detector = null;
		await previous?.dispose();
		try {
			const selected = await asked.goOn();
			elsewhere = null;
			await begin(selected);
		} finally { if (workspace && active()) startDetection(workspace); }
	}
	async function leaveElsewhere() {
		const asked = elsewhere; elsewhere = null;
		await asked?.leave();
	}
	function plural(key: string, count: number, values: Record<string, string | number> = {}) {
		return $_(`lore_local.${key}_${count === 1 ? 'one' : 'other'}`, { values: { count, ...values } });
	}
	/** Reconnect the folder this project used last time. Nothing is written; it only compares. */
	async function restore() {
		if (!numericId || !getAuthToken(serverUrl)) return;
		restoring = true;
		try {
			const found = await LocalWorkspace.restore(serverUrl, numericId, accountId, active, token);
			if (!found || workspace) return;
			if (!(found instanceof LocalWorkspace)) { elsewhere = found; return; }
			workspace = found;
			try { await refresh(); } finally { if (active()) startDetection(found); }
		} finally { restoring = false; }
	}
	async function disconnect() {
		if (!workspace || !await confirmAction({
			title: $_('lore_local.confirm_disconnect_title', { values: { project: projectName } }),
			body: $_('lore_local.confirm_disconnect_body', { values: { folder: workspace.folder } }),
			confirm: $_('lore_local.disconnect'), cancel: $_('common.cancel')
		})) return;
		const previous = detector; detector = null;
		await previous?.dispose();
		await workspace.forget();
		workspace = null; snapshot = null; staged = {}; lastChecked = ''; summary = '';
	}
	async function publish() {
		if (!workspace) return;
		const deletions = chosen.filter((item) => item.localHash === null);
		if (deletions.length && !await confirmAction({
			title: plural('confirm_delete_title', deletions.length, { project: projectName }),
			body: $_('lore_local.confirm_delete_body', { values: { files: listed(deletions.map((item) => item.path)) } }),
			confirm: $_('lore_local.confirm_delete_action'), cancel: $_('common.cancel'), danger: true
		})) return;
		const selection = [...chosen];
		await workspace.unstageAll();
		await workspace.stageMany(selection, true);
		const result = await workspace.publish(token(), summary, (done, total) => { progress = { verb: 'publishing', done, total }; }, canCommit);
		summary = '';
		await refresh();
		status = `${plural('published', result.completed.length)} ${result.warnings.join(' ')}`.trim();
	}
	/** Unchanged local files are simply updated (their old bytes go to backups); removals are asked about. */
	async function getUpdates(selection: Change[]) {
		if (!workspace || !selection.length) return;
		const removals = selection.filter((c) => c.remoteEtag === null && c.localHash !== null);
		if (removals.length && !await confirmAction({
			title: plural('confirm_remove_title', removals.length),
			body: $_('lore_local.confirm_remove_body', { values: { files: listed(removals.map((c) => c.path)) } }),
			confirm: $_('lore_local.get_updates'), cancel: $_('common.cancel')
		})) return;
		await pull(selection);
	}
	// The toolbar's "Get updates" asks for the pull itself, possibly before the
	// remembered folder is back. With no folder or no connection the ask is dropped.
	let pullHandled = 0;
	$effect(() => {
		const asked = pullRequest;
		if (asked === pullHandled || restoring || busy || (workspace && !snapshot)) return;
		pullHandled = asked;
		if (workspace && snapshot?.online) untrack(() => void perform(() => getUpdates(incoming)));
	});
	async function pull(selection: Change[]) {
		if (!workspace) return;
		const count = await workspace.pull(token(), selection, (done, total) => { progress = { verb: 'downloading', done, total }; });
		await refresh(); status = plural('applied', count);
	}
	async function openLocal(path: string, reveal: boolean) {
		const opened = await workspace?.openFile(path, reveal);
		if (!reveal && opened === 'folder') status = $_('lore_local.opened_folder_instead');
	}
	async function useAllServer() {
		const all = [...conflicts];
		if (!all.length || !await confirmAction({
			title: $_('lore_local.confirm_all_server_title', { values: { count: all.length } }),
			body: $_('lore_local.confirm_all_server_body', { values: { files: listed(all.map((c) => c.path)) } }),
			confirm: $_('lore_local.use_all_server'), cancel: $_('common.cancel'), danger: true
		})) return;
		await pull(all);
	}
	async function keepAllMine() {
		const all = [...conflicts];
		if (!workspace || !all.length || !await confirmAction({
			title: $_('lore_local.confirm_all_mine_title', { values: { count: all.length } }),
			body: $_('lore_local.confirm_all_mine_body', { values: { files: listed(all.map((c) => c.path)) } }),
			confirm: $_('lore_local.keep_all_mine'), cancel: $_('common.cancel')
		})) return;
		for (const change of all) await workspace.resolveKeepLocal(change);
		await refresh();
	}
	async function useServer(change: Change) {
		if (!await confirmAction({
			title: $_('lore_local.confirm_use_server_title', { values: { path: change.path } }),
			body: $_('lore_local.confirm_use_server_body'),
			confirm: $_('lore_local.use_server'), cancel: $_('common.cancel'), danger: true
		})) return;
		await pull([change]);
	}
	async function keepMine(change: Change) {
		if (!workspace || !await confirmAction({
			title: $_('lore_local.confirm_keep_title', { values: { path: change.path } }),
			body: change.localHash === null ? $_('lore_local.confirm_keep_deleted_body') : $_('lore_local.confirm_keep_body'),
			confirm: $_('lore_local.keep_mine'), cancel: $_('common.cancel')
		})) return;
		await workspace.resolveKeepLocal(change); await refresh();
	}
	function listed(paths: string[]) {
		const shown = paths.slice(0, 8).join(', ');
		return paths.length > 8 ? $_('lore_local.and_more', { values: { files: shown, count: paths.length - 8 } }) : shown;
	}
	function size(bytes: number) {
		if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} ${$_('lore_local.unit_gib')}`;
		if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} ${$_('lore_local.unit_mib')}`;
		return `${Math.max(1, Math.ceil(bytes / 1024))} ${$_('lore_local.unit_kib')}`;
	}
	function kindLabel(change: Change) {
		if (change.kind === 'incoming') return $_(change.remoteEtag === null ? 'lore_local.kind_removed' : change.localHash === null ? 'lore_local.kind_new' : 'lore_local.kind_updated');
		return $_(`lore_local.kind_${change.kind}`);
	}
	/** Group by top-level folder so a 500-file project reads as a handful of rows. */
	function groups(changes: Change[]) {
		const map = new Map<string, Change[]>();
		for (const change of changes) {
			const slash = change.path.indexOf('/');
			const key = slash === -1 ? '' : change.path.slice(0, slash);
			map.set(key, [...(map.get(key) ?? []), change]);
		}
		return [...map].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)))
			.map(([name, items]) => ({ name, items, bytes: items.reduce((sum, c) => sum + c.size, 0) }));
	}
	function inside(group: string, path: string) { return group ? path.slice(group.length + 1) : path; }
	function setIndeterminate(node: HTMLInputElement, value: boolean) {
		node.indeterminate = value;
		return { update(next: boolean) { node.indeterminate = next; } };
	}
	function stageAll(changes: Change[], checked: boolean) {
		for (const change of changes) {
			if (checked) delete held[change.path];
			else held[change.path] = true;
		}
	}
	let detectionWord = $derived(detectionStatus.paused ? $_('lore_local.paused') : detectionStatus.checking ? $_('lore_local.checking') : $_('lore_local.watching'));
	let headline = $derived.by(() => {
		if (!snapshot) return $_('lore_local.comparing');
		if (firstDownload) return $_('lore_local.status_first', { values: { project: projectName } });
		if (upToDate) return $_('lore_local.status_up_to_date');
		const parts: string[] = [];
		if (conflicts.length) parts.push(plural('status_conflicts', conflicts.length));
		if (incoming.length) parts.push(plural('status_incoming', incoming.length));
		if (outgoing.length) parts.push(plural('status_outgoing', outgoing.length));
		return parts.join(' · ');
	});
</script>

{#snippet fileMenu(change: Change)}
	<details class="ll-menu" onfocusout={(event) => { const menu = event.currentTarget; if (!menu.contains(event.relatedTarget as Node | null)) menu.open = false; }}>
		<summary aria-label={$_('lore_local.file_actions', { values: { path: change.path } })}>⋯</summary>
		<div class="ll-menu-list">
			{#if onView && change.remoteEtag !== null}<button type="button" onclick={() => onView?.(change.path)}>{$_('lore_local.view_server')}</button>{/if}
			{#if change.localHash !== null}
				<button type="button" onclick={() => perform(() => openLocal(change.path, false), false)}>{$_('lore_local.open_editor')}</button>
				<button type="button" onclick={() => perform(() => openLocal(change.path, true), false)}>{$_('lore_local.show_folder')}</button>
			{/if}
		</div>
	</details>
{/snippet}

{#snippet fileGroups(changes: Change[], selectable: boolean)}
	{@const list = groups(changes)}
	<ul class="ll-groups">
		{#each list as group (group.name)}
			{@const picked = group.items.filter((c) => !held[c.path]).length}
			<li>
				<!-- Asked once for each folder: the next changed file must not shut what somebody is reading. -->
				<details use:opensWhen={untrack(() => changes.length <= 12 || list.length === 1)}>
					<summary>
						{#if selectable}
							<input class="w-check" type="checkbox" checked={picked === group.items.length} use:setIndeterminate={picked > 0 && picked < group.items.length}
								disabled={!canStage} aria-label={$_('lore_local.select_group', { values: { folder: group.name || $_('lore_local.root_group') } })}
								onclick={(event) => event.stopPropagation()}
								onchange={(event) => stageAll(group.items, event.currentTarget.checked)} />
						{/if}
						<span class="ll-folder">{group.name ? `${group.name}/` : $_('lore_local.root_group')}</span>
						<span class="ll-meta">{plural('files', group.items.length)} · {size(group.bytes)}</span>
					</summary>
					<ul class="ll-files">
						{#each group.items as change (change.path)}
							<li class="ll-row">
								{#if selectable}
									<label class="ll-file">
										<input class="w-check" type="checkbox" checked={!held[change.path]} disabled={!canStage}
											onchange={(event) => stageAll([change], event.currentTarget.checked)} />
										<span class="ll-kind" data-kind={change.kind}>{kindLabel(change)}</span>
										<span class="ll-path">{inside(group.name, change.path)}</span>
										<span class="ll-size">{size(change.size)}</span>
									</label>
									{@render fileMenu(change)}
								{:else}
									<div class="ll-file">
										<span class="ll-kind" data-kind={change.remoteEtag === null ? 'deleted' : 'added'}>{kindLabel(change)}</span>
										<span class="ll-path">{inside(group.name, change.path)}</span>
										<span class="ll-size">{change.remoteEtag === null ? '' : size(change.size)}</span>
									</div>
									{@render fileMenu(change)}
								{/if}
							</li>
						{/each}
					</ul>
				</details>
			</li>
		{/each}
	</ul>
{/snippet}

<section class="ll" aria-label={$_('lore_local.aria_label')} aria-busy={busy}>
	<div class="ll-page">
		{#if !native}
			<div class="ll-empty">
				<p class="ll-kicker">{$_('lore_local.kicker')}</p>
				<h2>{$_('lore_local.desktop_title')}</h2>
				<p class="ll-lead">{$_('lore_local.desktop_body')}</p>
				<p class="ll-note">{$_('lore_local.zip_note')}</p>
			</div>
		{:else if !workspace && restoring}
			<div class="ll-empty"><p class="ll-kicker">{$_('lore_local.kicker')}</p><h2>{$_('lore_local.reconnecting')}</h2></div>
		{:else if elsewhere}
			<div class="ll-empty">
				<p class="ll-kicker">{$_('lore_local.kicker')}</p>
				<h2>{$_('lore_local.elsewhere_title', { values: places })}</h2>
				<p class="ll-lead">{$_('lore_local.elsewhere_body', { values: { folder: elsewhere.folder, project: projectName, ...places } })}</p>
				<p class="ll-lead">{elsewhere.verdict === 'same' ? $_('lore_local.elsewhere_same', { values: { same: elsewhere.same, known: elsewhere.known, ...places } }) : $_('lore_local.elsewhere_unknown', { values: places })}</p>
				{#if error}<p role="alert" class="ll-notice ll-error">{error}</p>{/if}
				<div class="ll-actions">
					<button class="w-btn w-btn--lg" class:w-btn--primary={elsewhere.verdict === 'same'} disabled={busy} onclick={() => perform(goOnHere, false)}>{$_('lore_local.elsewhere_yes')}</button>
					<button class="w-btn w-btn--lg" disabled={busy} onclick={() => perform(leaveElsewhere, false)}>{$_('lore_local.elsewhere_no')}</button>
				</div>
				<p class="ll-note">{$_('lore_local.elsewhere_note')}</p>
			</div>
		{:else if !workspace}
			<div class="ll-empty">
				<p class="ll-kicker">{$_('lore_local.kicker')}</p>
				<h2>{$_('lore_local.setup_title', { values: { project: projectName } })}</h2>
				<p class="ll-lead">{$_('lore_local.setup_body')}</p>
				{#if error}<p role="alert" class="ll-notice ll-error">{error}</p>{/if}
				<button class="w-btn w-btn--primary w-btn--lg" disabled={busy} onclick={() => perform(connect, false)}>{busy ? $_('lore_local.choosing') : $_('lore_local.setup_action')}</button>
				<p class="ll-note">{$_('lore_local.separate_folder')}</p>
			</div>
		{:else}
			<header class="ll-head">
				<div class="ll-where">
					<p class="ll-kicker">{$_('lore_local.kicker')}</p>
					<code class="ll-folder-path" title={workspace.folder}>{workspace.folder}</code>
					<p class="ll-watch"><span class="w-dot" class:w-dot--ok={!detectionStatus.paused && snapshot?.online !== false} class:w-dot--off={detectionStatus.paused} class:w-dot--warn={snapshot?.online === false}></span>{detectionWord} · {lastChecked ? $_('lore_local.checked_at', { values: { time: lastChecked } }) : $_('lore_local.not_checked')}</p>
				</div>
				<div class="ll-tools">
					<button class="w-btn w-btn--sm" disabled={busy} onclick={() => perform(async () => { await workspace?.openFolder(); })}>{$_('lore_local.open_folder')}</button>
					<button class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={() => perform(refresh)}>{$_('lore_local.check_now')}</button>
					<button class="w-btn w-btn--sm w-btn--quiet" disabled={busy} aria-pressed={detectionStatus.paused} onclick={() => detector?.setPaused(!detectionStatus.paused)}>{detectionStatus.paused ? $_('lore_local.resume_detection') : $_('lore_local.pause_detection')}</button>
					<button class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={() => perform(connect, false)}>{$_('lore_local.change_folder')}</button>
					<button class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={() => perform(disconnect, false)}>{$_('lore_local.disconnect')}</button>
				</div>
			</header>

			<div class="ll-status" role="status">
				<h2>{headline}</h2>
				{#if firstDownload}<p>{$_('lore_local.status_first_body', { values: { files: plural('files', incoming.length), size: size(incomingBytes) } })}</p>
				{:else if upToDate}<p>{$_('lore_local.status_up_to_date_body')}</p>{/if}
				{#if progress?.verb === 'downloading'}
					<div class="ll-progress" role="progressbar" aria-valuemin="0" aria-valuemax={progress.total} aria-valuenow={progress.done}>
						<span style:width={`${progress.total ? (progress.done / progress.total) * 100 : 0}%`}></span>
					</div>
					<p class="ll-meta">{$_(`lore_local.${progress.verb}`, { values: { done: progress.done, total: progress.total } })}</p>
				{/if}
			</div>

			{#if error}<p role="alert" class="ll-notice ll-error">{error}</p>{/if}
			{#if status && !error}<p class="ll-notice">{status}</p>{/if}
			{#if detectionStatus.warning}<p role="status" class="ll-notice">{detectionStatus.warning}</p>{/if}
			{#if snapshot?.notice}<p role="status" class="ll-notice">{snapshot.notice}</p>{/if}
			{#if snapshot?.readOnly}<p class="ll-notice">{$_('lore_local.read_only')}</p>{/if}
			{#if snapshot?.reviewRequired}<p class="ll-notice">{$_('lore_local.review_required')}</p>{/if}

			{#if firstDownload}
				<div class="ll-section">
					<button class="w-btn w-btn--primary w-btn--lg" disabled={busy || !snapshot?.online} onclick={() => perform(() => getUpdates(incoming))}>{busy && progress ? $_('lore_local.working') : $_('lore_local.download_action', { values: { project: projectName } })}</button>
					<details class="ll-peek"><summary>{$_('lore_local.see_files')}</summary>{@render fileGroups(incoming, false)}</details>
				</div>
			{:else}
				{#if conflicts.length}
					<section class="ll-section" aria-labelledby="ll-conflicts">
						<div class="ll-section-head"><h3 id="ll-conflicts">{$_('lore_local.conflicts_title')}<span class="w-count">{conflicts.length}</span></h3>
							{#if conflicts.length > 1}
								<div class="ll-actions">
									<button class="w-btn w-btn--sm" disabled={busy || !mayPublish || !snapshot?.online || snapshot.readOnly || snapshot.reviewRequired} onclick={() => perform(keepAllMine)}>{$_('lore_local.keep_all_mine')}</button>
									<button class="w-btn w-btn--sm" disabled={busy || !snapshot?.online} onclick={() => perform(useAllServer)}>{$_('lore_local.use_all_server')}</button>
								</div>
							{/if}
						</div>
						<p class="ll-help">{$_('lore_local.conflicts_body')}</p>
						<ul class="ll-files">
							{#each conflicts as change (change.path)}
								<li class="ll-file ll-conflict">
									<span class="ll-kind" data-kind="conflict">{$_('lore_local.kind_conflict')}</span>
									<span class="ll-path">{change.path}</span>
									<span class="ll-actions">
										<button class="w-btn w-btn--sm" disabled={busy || !mayPublish || !snapshot?.online || snapshot.readOnly || snapshot.reviewRequired} onclick={() => perform(() => keepMine(change))}>{$_('lore_local.keep_mine')}</button>
										<button class="w-btn w-btn--sm" disabled={busy || !snapshot?.online} onclick={() => perform(() => useServer(change))}>{$_('lore_local.use_server')}</button>
										{@render fileMenu(change)}
									</span>
								</li>
							{/each}
						</ul>
					</section>
				{/if}

				{#if incoming.length}
					<section class="ll-section" aria-labelledby="ll-incoming">
						<div class="ll-section-head">
							<h3 id="ll-incoming">{$_('lore_local.incoming_title')}<span class="w-count">{incoming.length}</span></h3>
							<button class="w-btn" class:w-btn--primary={primary === 'updates'} disabled={busy || !snapshot?.online} onclick={() => perform(() => getUpdates(incoming))}>{$_('lore_local.get_updates')}</button>
						</div>
						<p class="ll-help">{$_('lore_local.updates_note')}</p>
						{@render fileGroups(incoming, false)}
					</section>
				{/if}

				<section class="ll-section" aria-labelledby="ll-outgoing">
					<div class="ll-section-head">
						<h3 id="ll-outgoing">{$_('lore_local.outgoing_title')}<span class="w-count">{outgoing.length}</span></h3>
						{#if outgoing.length}
							<div class="ll-actions">
								<button class="w-btn w-btn--sm w-btn--quiet" disabled={!canStage || stagedCount === outgoing.length} onclick={() => stageAll(outgoing, true)}>{$_('lore_local.select_all')}</button>
								<button class="w-btn w-btn--sm w-btn--quiet" disabled={busy || !stagedCount} onclick={() => stageAll(outgoing, false)}>{$_('lore_local.clear_selection')}</button>
							</div>
						{/if}
					</div>
					{#if outgoing.length}
						{@render fileGroups(outgoing, true)}
						<div class="ll-publish">
							{#if progress?.verb === 'publishing'}
								<div class="ll-progress" role="progressbar" aria-valuemin="0" aria-valuemax={progress.total} aria-valuenow={progress.done}>
									<span style:width={`${progress.total ? (progress.done / progress.total) * 100 : 0}%`}></span>
								</div>
								<p class="ll-meta">{$_('lore_local.publishing', { values: { done: progress.done, total: progress.total } })}</p>
							{/if}
							<label class="ll-label" for="ll-summary">{$_('lore_local.summary_label')}</label>
							<textarea id="ll-summary" class="w-field" rows="2" maxlength="2000" bind:value={summary} disabled={busy || !mayPublish || snapshot?.readOnly || snapshot?.reviewRequired} placeholder={$_('lore_local.summary_placeholder')}></textarea>
							<div class="ll-publish-row">
								<p class="ll-meta">{!stagedCount ? $_('lore_local.hint_select') : !summary.trim() ? $_('lore_local.hint_summary') : $_('lore_local.publish_note')}</p>
								<button class="w-btn" class:w-btn--primary={primary === 'publish'} disabled={busy || !canPublish} onclick={() => perform(publish)}>{busy && progress?.verb === 'publishing' ? $_('lore_local.working') : stagedCount ? plural('publish_action', stagedCount) : $_('lore_local.publish')}</button>
							</div>
						</div>
					{:else}
						<p class="ll-help">{$_('lore_local.no_outgoing')}</p>
					{/if}
				</section>
			{/if}
		{/if}
	</div>
</section>

<style>
	.ll { color: var(--w-text); font: var(--w-t-ui); }
	.ll-page { max-width: 880px; margin: 0 auto; padding: 32px clamp(18px, 4vw, 48px) 56px; }
	h2 { font: var(--w-t-title); margin: 0; color: var(--w-text); }
	h3 { font: var(--w-t-label); display: flex; align-items: baseline; gap: 8px; margin: 0; }
	p { margin: 0; }
	.ll-kicker { font: var(--w-t-kicker); text-transform: uppercase; letter-spacing: 0.1em; color: var(--w-faint); margin-bottom: 6px; }
	.ll-lead { color: var(--w-mute); max-width: 60ch; margin: 10px 0 22px; }
	.ll-note, .ll-help, .ll-meta { font: var(--w-t-small); color: var(--w-mute); }
	.ll-meta { color: var(--w-faint); }
	.ll-note { margin-top: 14px; }
	.ll-empty .ll-notice { margin-bottom: 14px; }
	.ll-empty { padding-top: 6vh; }

	.ll-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px 20px; padding-bottom: 16px; border-bottom: var(--w-bw) solid var(--w-line); }
	.ll-where { min-width: 0; }
	.ll-folder-path { display: block; font: var(--w-t-mono); font-size: 13px; color: var(--w-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 52ch; }
	.ll-watch { display: flex; align-items: center; gap: 8px; margin-top: 6px; font: var(--w-t-small); color: var(--w-faint); }
	.ll-tools, .ll-actions { display: flex; flex-wrap: wrap; gap: 6px; }

	.ll-status { padding: 26px 0 6px; }
	.ll-status p { color: var(--w-mute); margin-top: 6px; }
	.ll-progress { height: 4px; border-radius: 2px; background: var(--w-line-strong); overflow: hidden; margin-top: 16px; max-width: 420px; }
	.ll-progress span { display: block; height: 100%; background: var(--w-accent); transition: width var(--w-dur-1) linear; }

	.ll-notice { margin-top: 14px; padding: 10px 14px; border: var(--w-bw) solid var(--w-line-strong); border-radius: var(--radius-md, 8px); font: var(--w-t-small); color: var(--w-text); }
	.ll-error { border-color: color-mix(in srgb, var(--w-danger) 45%, transparent); background: color-mix(in srgb, var(--w-danger) 8%, var(--w-bg)); }

	.ll-section { padding: 22px 0; border-bottom: var(--w-bw) solid var(--w-line); }
	.ll-section:last-child { border-bottom: 0; }
	.ll-section-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; min-height: 32px; }
	.ll-section-head + .ll-help { margin-top: 4px; }
	.ll-help { margin-bottom: 10px; max-width: 64ch; }
	.ll-peek { margin-top: 18px; }
	.ll-peek > summary, details > summary { cursor: pointer; }
	.ll-peek > summary { font: var(--w-t-small); color: var(--w-mute); }

	.ll-groups, .ll-files { list-style: none; margin: 0; padding: 0; }
	.ll-groups > li { border-top: var(--w-bw) solid var(--w-line); }
	.ll-groups > li:last-child { border-bottom: var(--w-bw) solid var(--w-line); }
	.ll-groups summary { display: flex; align-items: center; gap: 10px; min-height: 36px; padding: 0 6px; list-style: none; }
	.ll-groups summary::-webkit-details-marker { display: none; }
	.ll-groups summary::before { content: ''; width: 6px; height: 6px; border-right: 1.5px solid var(--w-faint); border-bottom: 1.5px solid var(--w-faint); transform: rotate(-45deg); transition: transform var(--w-dur-1); flex: none; }
	.ll-groups details[open] > summary::before { transform: rotate(45deg); }
	.ll-groups summary:hover, .ll-file:hover { background: color-mix(in srgb, var(--w-raise) 70%, transparent); }
	.ll-folder { font: var(--w-t-label); flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.ll-files .ll-file { display: grid; grid-template-columns: auto 5.5rem minmax(0, 1fr) auto; align-items: center; gap: 10px; min-height: 32px; padding: 0 6px 0 22px; }
	.ll-section > .ll-files .ll-file { padding-left: 6px; }
	.ll-files div.ll-file { grid-template-columns: 5.5rem minmax(0, 1fr) auto; }
	.ll-conflict { grid-template-columns: 5.5rem minmax(0, 1fr) auto !important; border-top: var(--w-bw) solid var(--w-line); min-height: 44px !important; }
	.ll-kind { font: var(--w-t-caption); color: var(--w-mute); display: inline-flex; align-items: center; gap: 6px; }
	.ll-kind::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--w-faint); flex: none; }
	.ll-kind[data-kind='added']::before { background: var(--w-ok); }
	.ll-kind[data-kind='modified']::before, .ll-kind[data-kind='incoming']::before { background: var(--w-info); }
	.ll-kind[data-kind='deleted']::before { background: var(--w-danger); }
	.ll-kind[data-kind='conflict']::before { background: var(--w-warn); }
	.ll-path { font: var(--w-t-small); overflow-wrap: anywhere; min-width: 0; }
	.ll-path small { display: block; color: var(--w-warn); }
	.ll-size { font: var(--w-t-micro); color: var(--w-faint); white-space: nowrap; }
	label.ll-file { cursor: pointer; }

	.ll-row { display: flex; align-items: center; gap: 4px; }
	.ll-row > .ll-file { flex: 1; min-width: 0; }
	.ll-menu { position: relative; flex: none; }
	.ll-menu > summary { list-style: none; cursor: pointer; padding: 0 8px; min-height: 28px; display: flex; align-items: center; color: var(--w-mute); }
	.ll-menu > summary::before { content: none !important; }
	.ll-menu > summary::-webkit-details-marker { display: none; }
	.ll-menu-list { position: absolute; right: 0; top: 100%; z-index: 5; display: grid; min-width: 190px; padding: 4px; border: 1px solid var(--w-line-strong); border-radius: 6px; background: var(--w-raise); }
	.ll-menu-list button { text-align: left; background: none; border: 0; color: inherit; padding: 6px 10px; cursor: pointer; }
	.ll-menu-list button:hover, .ll-menu-list button:focus-visible { background: var(--w-line); }
	.ll-publish { margin-top: 18px; display: grid; gap: 8px; max-width: 640px; }
	.ll-label { font: var(--w-t-label); }
	.ll-publish textarea { width: 100%; resize: vertical; min-height: 60px; }
	.ll-publish-row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }

	@container (max-width: 640px) {
		.ll-files .ll-file { grid-template-columns: auto 4.5rem minmax(0, 1fr); padding-left: 6px; }
		.ll-files div.ll-file { grid-template-columns: 4.5rem minmax(0, 1fr); }
		.ll-conflict { grid-template-columns: minmax(0, 1fr) auto !important; }
		.ll-conflict .ll-kind, .ll-size { display: none; }
		.ll-folder-path { max-width: 100%; }
	}
</style>
