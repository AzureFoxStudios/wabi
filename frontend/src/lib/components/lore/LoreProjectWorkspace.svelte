<script lang="ts">
	import { _ } from '$lib/i18n';
	import { pendingNav, takePendingNav } from '$lib/pendingNav';
	import { copyToClipboard } from '$lib/shareToChannel';
	import { onMount, onDestroy, untrack } from 'svelte';
	import { currentUser, getSocket } from '$lib/socket';
	import { isGuestAccount } from '$lib/guestAccount';
	import { loreControls } from '$lib/lore/loreAccess';
	import { myLoreAccess } from '$lib/lore/myLoreAccess';
	import { getApiBase } from '$lib/api/utils';
	import { getAuthToken, getStoredDbUserId, authSessionGeneration } from '$lib/authSession';
	import {
		getAllLoreChanges, getLoreRepo, listLoreFiles, getLoreRepoHistory, getLoreBranches, checkLoreHealth,
		getSignedLoreUrl, downloadLoreFileText, downloadLoreProject, uploadLoreFile,
		createLoreRepo, createLoreBranch, deleteLoreRepo, deleteLoreFile, lockLoreFile, unlockLoreFile,
		reviewLoreBranch, updateLoreRepoSettings, parseLoreChannelId,
		type LoreRepo, type LoreFileInfo, type LoreRevision, type LoreBranch, type LoreChangeEntry
	} from '$lib/api/lore';
	import { findReadmePath } from '$lib/lore/readmeDefault';
	import { enginePrivatePath } from '$lib/loreLocalChanges';
	import { formatBytes, isMirror, previewKind, uploadPath, SelectionEpoch } from '$lib/lore/workspacePresentation';
	import { confirmAction as ask } from '$lib/confirm';
	import ContextMenu, { type MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import LoreDialog from './LoreDialog.svelte';
	import LoreFileTree from './LoreFileTree.svelte';
	import LoreFileViewer from './LoreFileViewer.svelte';
	import LoreLocalChanges from './LoreLocalChanges.svelte';
	import LoreCommitLog from './LoreCommitLog.svelte';
	import LoreHistoryBrowser from './LoreHistoryBrowser.svelte';
	import LoreRolesAdmin from './LoreRolesAdmin.svelte';
	import LoreGitBackup from './LoreGitBackup.svelte';
	import LoreConnectModal from './LoreConnectModal.svelte';
	import LoreConnectPanel from '../sidebar/LoreConnectPanel.svelte';
	import LoreWhatsNew from './LoreWhatsNew.svelte';
	import { changeRows, newestTime, readSeen, writeSeen, type ChangedFile } from '$lib/lore/whatsNew';
	import './loreWorkspace.css';

	let { channelKey, projectName, serverUrl, accountId, projects = [], onSelectProject, compactHeader = false, preview = false, initialFilePath }: {
		channelKey: string; projectName: string; serverUrl: string; accountId: string;
		preview?: boolean; initialFilePath?: string; compactHeader?: boolean; projects?: { id: string; name: string }[]; onSelectProject?: (id: string) => void;
	} = $props();
	const session = authSessionGeneration(serverUrl);
	const channelId = parseLoreChannelId(channelKey)!;
	let alive = true;
	const loads = new SelectionEpoch(), previews = new SelectionEpoch();
	// Like a desktop Git client, a project opens on its commits.
	let tab = $state('history');
	let repo = $state<LoreRepo | null>(null);
	let files = $state<LoreFileInfo[]>([]);
	let revisions = $state<LoreRevision[]>([]);
	let branches = $state<LoreBranch[]>([]);
	let loading = $state(true);
	let health = $state('checking');
	let error = $state('');
	/** The repository itself could not be read, so it is not known whether there is one. */
	let loadFailed = $state(false);
	let notice = $state('');
	let busy = $state('');
	let selectedPath = $state<string | null>(null);
	let previewKey = $state(0);
	let selectedContent = $state<string | null>(null);
	let selectedMedia = $state<string | null>(null);
	let fileLoading = $state(false);
	let fileError = $state('');
	let fileDirty = $state(false);
	let stalePreview = $state(false);
	let fileTreeVisible = $state(true);
	// In the desktop app the folder reconnects as soon as the project opens, so the toolbar counts are live.
	let localOpened = $state(typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window);
	let historyOpened = $state(true);
	let historyPath = $state('');
	let commitFocus = $state.raw<{ hash: string; file?: ChangedFile } | null>(null);
	let pullRequest = $state(0);
	let counts = $state({ outgoing: 0, incoming: 0, conflicts: 0 });
	let showConnect = $state(false);
	let showTokens = $state(false);
	let settingsSection = $state<'general' | 'permissions'>('general');
	let permissionDirty = $state(false);
	let reviewDraft = $state<boolean | null>(null);
	let queue = $state<File[]>([]);
	let queueFolder = $state(false);
	let destination = $state('uploads');
	let uploadSummary = $state('');
	let uploadProgress = $state('');
	let cancelUpload = false;
	let uploadInput: HTMLInputElement, folderInput: HTMLInputElement;
	let createOpen = $state(false);
	let starterChosen = $state('');
	let newPath = $state('README.md');
	let newText = $state('# New document\n\n');
	const starters = [
	{
		"name": "Document",
		"path": "README.md",
		"text": "# New document\n\n"
	},
	{
		"name": "Rust module",
		"path": "src/module.rs",
		"text": "pub fn hello() -> &'static str {\n    \"Hello, Wabi!\"\n}\n"
	},
	{
		"name": "TypeScript module",
		"path": "src/module.ts",
		"text": "export function hello(): string {\n  return 'Hello, Wabi!';\n}\n"
	},
	{
		"name": "Python script",
		"path": "scripts/script.py",
		"text": "def hello():\n    return \"Hello, Wabi!\"\n"
	},
	{
		"name": "Cargo manifest",
		"path": "Cargo.toml",
		"text": "[package]\nname = \"example\"\nversion = \"0.1.0\"\n"
	},
	{
		"name": "Package manifest",
		"path": "package.json",
		"text": "{\n  \"name\": \"example\",\n  \"version\": \"0.1.0\"\n}\n"
	}
];
	let branchOpen = $state(false);
	let newBranch = $state('');
	let branchFrom = $state('main');
	let confirmation = $state<{ kind: 'file' | 'detach' | 'delete'; path: string; expected: string; etag?: string } | null>(null);
	let confirmationText = $state('');
	let contextTarget = $state<{ path: string; folder: boolean; x: number; y: number } | null>(null);
	let initialReadmeOpened = false;
	let refreshTimer: ReturnType<typeof setTimeout> | undefined;
	let readOnly = $derived(isMirror(repo));
	/** One answer per button, from this person's own rights on the server. */
	let may = $derived(loreControls($myLoreAccess, $currentUser, { preview, mirror: readOnly }));
	// Whoever loses the roles pane while it is open is back on the general page.
	$effect(() => { if (!may.canManageRoles && settingsSection === 'permissions') { settingsSection = 'general'; permissionDirty = false; } });
	$effect(() => { if (!preview && !loading && repo && $pendingNav?.kind === 'lore_file' && $pendingNav.channelId === channelKey) { const ref = takePendingNav('lore_file', channelKey); if (ref?.kind === 'lore_file') { if (files.some(file => file.path === ref.filePath)) void openFile(ref.filePath, ref.lines ?? null); else error = $_('lore_project.linked_missing'); } } });
	let selectedFile = $derived(files.find(file => file.path === selectedPath) ?? null);
	let reviewQueue = $derived(branches.filter(branch => branch.name.startsWith('uploads/')));
	let workBranches = $derived(branches.filter(branch => !branch.name.startsWith('uploads/')));
	let currentBranch = $derived(branches.some(branch => branch.name === 'main') || !branches.length ? 'main' : branches[0].name);
	let changeCount = $derived(counts.outgoing + counts.incoming + counts.conflicts);
	let reviewDirty = $derived(reviewDraft !== null && reviewDraft !== !!repo?.auto_branch_on_upload);

	/** Which files each revision changed. After the first time only what came since is asked for, one request after the other. */
	let feed = $state.raw<LoreChangeEntry[] | null>(null);
	let feedError = $state('');
	let feedTurn = Promise.resolve();
	function loadFeed() {
		feedTurn = feedTurn.then(async () => {
			if (!active()) return;
			try {
				const more = await getAllLoreChanges(token(), channelId, feed?.at(-1)?.seq);
				if (active()) { feed = [...(feed ?? []), ...more]; feedError = ''; }
			} catch (e) { if (active()) { feed ??= []; feedError = e instanceof Error ? e.message : String(e); } }
		});
	}
	$effect(() => { if (revisions.length) untrack(loadFeed); });

	/** When this person last looked at What's new here; what came later is marked there and counted beside its name. */
	let seen = $state(untrack(() => readSeen(serverUrl, accountId, channelKey)));
	const me = $derived(Number(accountId) || 0);
	const newCount = $derived(changeRows(revisions, [], seen, me).filter((row) => row.fresh).length);
	function noteSeen() {
		const newest = newestTime(revisions);
		if (!preview && newest) writeSeen(serverUrl, accountId, channelKey, newest);
		return newest;
	}
	// The first visit marks nothing: everything would be new.
	$effect(() => { if (seen === null && revisions.length) untrack(() => { seen = noteSeen(); }); });
	// Marks stay while the page is open. Leaving it, or closing the app there, counts as having looked.
	$effect(() => { if (tab === 'timeline' && revisions.length) untrack(noteSeen); });
	function openCommit(hash: string, file?: ChangedFile) { commitFocus = { hash, file }; historyPath = ''; navigate('history'); }

	function active() {
		return alive && getApiBase().replace(/\/+$/, '') === serverUrl.replace(/\/+$/, '') &&
			authSessionGeneration(serverUrl) === session && String(getStoredDbUserId(serverUrl) ?? '') === accountId;
	}
	function token(): string {
		if (!active()) throw new Error($_('lore_project.account_changed'));
		const value = getAuthToken(serverUrl); if (!value) throw new Error($_('lore_project.sign_in_project')); return value;
	}
	async function reload() {
		const request = loads.begin(); loading = true;
		try {
			const auth = token();
			const nextRepo = await getLoreRepo(auth, channelId);
			const [nextFiles, nextHistory, nextBranches] = nextRepo ? await Promise.all([
				listLoreFiles(auth, channelId), getLoreRepoHistory(auth, channelId), getLoreBranches(auth, channelId)
			]) : [[], [], []];
			if (!active() || !loads.current(request)) return;
			repo = nextRepo; files = nextFiles; revisions = nextHistory; branches = nextBranches; error = ''; loadFailed = false;
			if (!initialReadmeOpened && files.length) {
				initialReadmeOpened = true;
				const path = initialFilePath || findReadmePath(files); if (path && !selectedPath && tab === 'files') void openFile(path);
			}
		} catch (e) { if (active() && loads.current(request)) { loadFailed = true; error = e instanceof Error ? e.message : $_('lore_project.load_repo_failed'); } }
		finally { if (loads.current(request)) loading = false; }
	}
	async function refreshHealth() {
		try { const result = await checkLoreHealth(token()); if (active()) health = result.status; }
		catch { if (active()) health = 'error'; }
	}
	function scheduleRefresh() {
		clearTimeout(refreshTimer);
		refreshTimer = setTimeout(() => { if (!active()) return; if (busy) scheduleRefresh(); else void reload(); }, 500);
	}
	onMount(() => {
		void reload(); void refreshHealth();
		const socket = getSocket();
		const invalidated = (payload: { path?: string }) => { if (payload?.path === selectedPath) stalePreview = true; scheduleRefresh(); };
		const reconnected = () => { scheduleRefresh(); void refreshHealth(); };
		socket?.on('lore:file-changed', invalidated as never); socket?.on('connect', reconnected);
		return () => { socket?.off('lore:file-changed', invalidated as never); socket?.off('connect', reconnected); };
	});
	onDestroy(() => { alive = false; cancelUpload = true; loads.dispose(); previews.dispose(); clearTimeout(refreshTimer); });

	async function run(label: string, action: (auth: string) => Promise<void>) {
		if (busy) return;
		busy = label; error = ''; notice = '';
		try { await action(token()); if (active()) await reload(); }
		catch (e) { if (active()) error = e instanceof Error ? e.message : $_('lore_project.action_failed', { values: { label } }); myLoreAccess.refresh(); }
		finally { if (alive) busy = ''; }
	}
	function starterLabel(name: string) { return ({ 'Document': $_('lore_project.starter_document'), 'Rust module': $_('lore_project.starter_rust'), 'TypeScript module': $_('lore_project.starter_typescript'), 'Python script': $_('lore_project.starter_python'), 'Cargo manifest': $_('lore_project.starter_cargo'), 'Package manifest': $_('lore_project.starter_package') } as Record<string, string>)[name] ?? name; }
	function navigate(next: string) {
		if (tab === 'timeline' && next !== tab) seen = newestTime(revisions) || seen;
		tab = next;
		if (next === 'changes') localOpened = true;
		if (next === 'history') historyOpened = true;
	}
	/** Unsaved words are only dropped on a clear yes. */
	const mayDiscard = (title: string) => ask({ title, confirm: $_('common.discard'), cancel: $_('common.cancel'), danger: true });
	async function chooseProject(id: string) {
		if (busy || id === channelKey) return;
		if (!(fileDirty || permissionDirty || reviewDirty) || await mayDiscard($_('lore_project.discard_leave'))) onSelectProject?.(id);
	}
	let linkedLines = $state<{ start: number; end: number } | null>(null);
	async function openFile(path: string, lines: { start: number; end: number } | null = null) {
		if (fileDirty && !(await mayDiscard($_('lore_project.discard_editor')))) return;
		const request = previews.begin();
		linkedLines = lines; previewKey++; selectedPath = path; selectedContent = null; selectedMedia = null; fileLoading = true; fileError = ''; fileDirty = false; stalePreview = false; navigate('files');
		// A phone has room for the list or the file, not both; the toolbar brings the list back.
		if (phone()) fileTreeVisible = false;
		const info = files.find(file => file.path === path), kind = previewKind(path);
		try {
			const auth = token();
			if (kind === 'text' && (info?.size ?? Infinity) <= 2 * 1024 * 1024) {
				const result = await downloadLoreFileText(auth, channelId, path);
				if (active() && previews.current(request)) selectedContent = result.content;
			} else if (['image', 'audio', 'video'].includes(kind)) {
				const url = await getSignedLoreUrl(auth, channelId, path);
				if (active() && previews.current(request)) selectedMedia = url;
			}
		} catch (e) { if (active() && previews.current(request)) fileError = e instanceof Error ? e.message : $_('lore_project.load_file_failed'); }
		finally { if (previews.current(request)) fileLoading = false; }
	}
	function copyLineLink(start: number, end: number) {
		if (!selectedPath) return;
		const params = new URLSearchParams({ wabiNav: 'lore_file', channelId: channelKey, path: selectedPath, lines: start === end ? String(start) : `${start}-${end}` });
		void copyToClipboard(`${serverUrl.replace(/\/$/, '')}/?${params}`).catch(() => { error = $_('lore_project.copy_link_failed'); });
	}
	const phone = () => window.matchMedia('(max-width: 640px)').matches;
	function closeFile() { if (phone()) fileTreeVisible = true; previews.begin(); selectedPath = null; selectedContent = null; selectedMedia = null; fileDirty = false; fileLoading = false; fileError = ''; }
	function comparePath(path: string) { historyPath = path; contextTarget = null; navigate('history'); }
	async function download(path: string) {
		try { const url = await getSignedLoreUrl(token(), channelId, path); if (!active()) return; const anchor = document.createElement('a'); anchor.href = url; anchor.download = path.split('/').pop() ?? 'file'; anchor.rel = 'noopener'; anchor.click(); }
		catch (e) { if (active()) error = e instanceof Error ? e.message : $_('lore_project.download_failed'); }
	}
	function queueFiles(event: Event, folder: boolean) {
		const input = event.currentTarget as HTMLInputElement;
		queue = Array.from(input.files ?? []).filter(file => !enginePrivatePath(file.webkitRelativePath || file.name)); input.value = ''; queueFolder = folder;
		uploadSummary = `Add ${queue.length} file${queue.length === 1 ? '' : 's'}`;
	}
	function plannedPath(file: File) { return uploadPath(file.name, queueFolder ? file.webkitRelativePath : '', destination); }
	async function uploadSelection() {
		if (!queue.length || !uploadSummary.trim() || !may.canStage) return;
		const selected = [...queue], summary = uploadSummary.trim(); cancelUpload = false;
		await run($_('lore_project.busy_uploading_files'), async auth => {
			// Validate every destination before starting, and use preconditions for overwrites.
			const planned = selected.map(file => ({ file, path: plannedPath(file) }));
			if (planned.some(item => enginePrivatePath(item.path))) throw new Error($_('lore_project.upload_stopped'));
			if (new Set(planned.map(item => item.path)).size !== planned.length) throw new Error($_('lore_project.same_destination'));
			for (let index = 0; index < planned.length; index++) {
				if (cancelUpload || !active()) break;
				const item = planned[index], previous = files.find(file => file.path === item.path);
				if (previous && !previous.etag) throw new Error($_('lore_project.version_id_missing', { values: { path: item.path } }));
				uploadProgress = `${index + 1} of ${planned.length}`;
				const result = await uploadLoreFile(auth, channelId, item.path, item.file, summary, previous?.etag ?? null);
				if (!active()) return;
				queue = queue.filter(file => file !== item.file);
				notice = result.pending_review ? $_('lore_project.sent_review') : $_('lore_project.uploaded_revisions');
			}
			if (cancelUpload) notice = $_('lore_project.upload_stopped');
		});
		uploadProgress = '';
	}
	function askToRemove(kind: 'file' | 'detach' | 'delete', path: string) {
		confirmationText = ''; contextTarget = null;
		confirmation = { kind, path, expected: kind === 'file' ? path.split('/').pop()! : repo?.repoName ?? '', etag: files.find(file => file.path === path)?.etag ?? undefined };
	}
	async function executeConfirmation() {
		const action = confirmation;
		if (!action || confirmationText !== action.expected || !action.expected) return;
		await run($_('lore_project.busy_applying_change'), async auth => {
			if (action.kind === 'file') {
				if (!action.etag) throw new Error($_('lore_project.no_version_id'));
				await deleteLoreFile(auth, channelId, action.path, `Delete ${action.path}`, action.etag);
			} else await deleteLoreRepo(auth, channelId, action.kind);
			if (!active()) return; confirmation = null;
			if (action.kind !== 'file' || selectedPath === action.path) closeFile();
			notice = action.kind === 'detach' ? $_('lore_project.detached_notice') : $_('lore_project.change_done');
		});
	}
	async function settingsPane(next: 'general' | 'permissions') {
		if (permissionDirty && next !== settingsSection && !(await mayDiscard($_('lore_project.discard_perms')))) return;
		settingsSection = next;
	}
	async function decide(name: string, decision: 'approve' | 'reject') {
		const approving = decision === 'approve';
		if (!(await ask({
			title: $_(approving ? 'lore_project.confirm_approve' : 'lore_project.confirm_reject', { values: { name } }),
			confirm: $_(approving ? 'lore_project.approve_now' : 'lore_project.reject_now'), cancel: $_('common.cancel'), danger: !approving
		}))) return;
		await run($_(approving ? 'lore_project.busy_approving' : 'lore_project.busy_rejecting'), auth => reviewLoreBranch(auth, channelId, name, decision));
	}
	function openBranchForm() {
		branchFrom = branches.find(item => item.name === 'main')?.name ?? branches[0]?.name ?? '';
		branchOpen = true;
	}

	const SECTIONS = $derived<{ id: string; label: string; icon: IconName; count?: number }[]>([
		{ id: 'changes', label: $_('lore_project.tab_changes'), icon: 'transfers', count: changeCount },
		{ id: 'history', label: $_('lore_project.side_all_commits'), icon: 'history' },
		{ id: 'timeline', label: $_('whats_new.title'), icon: 'pulse', count: newCount },
		{ id: 'files', label: $_('places.files'), icon: 'file' },
		{ id: 'review', label: $_('lore_project.tab_review'), icon: 'checkSquare', count: reviewQueue.length },
		{ id: 'settings', label: $_('settings.title'), icon: 'gear' }
	]);

	const addItems = $derived<MenuEntry[]>([
		{ id: 'files', label: $_('lore_project.upload_files'), icon: 'upload', onSelect: () => { destination = 'uploads'; uploadInput.click(); } },
		{ id: 'folder', label: $_('lore_project.upload_folder'), icon: 'folder', onSelect: () => { destination = 'uploads'; folderInput.click(); } },
		{ id: 'text', label: $_('lore_project.new_text_file'), icon: 'file', onSelect: () => { createOpen = true; } }
	]);
	/** What can be done to a file or folder: the same rows from the preview's menu and a right-click in the tree. */
	function fileItems(path: string, folder = false): MenuEntry[] {
		const upload: MenuEntry = { id: 'upload', label: $_('lore_project.upload_here'), icon: 'upload', onSelect: () => { destination = path; uploadInput.click(); } };
		const copyPath: MenuEntry = { id: 'path', label: $_('lore_project.copy_path'), icon: 'copy', onSelect: () => void navigator.clipboard.writeText(path).catch(() => { error = $_('lore_project.copy_path_failed'); }) };
		if (folder) return may.canStage ? [upload, copyPath] : [copyPath];
		const locked = !!files.find(file => file.path === path)?.lockedBy;
		return [
			{ id: 'history', label: $_('lore_project.history_compare'), icon: 'history', onSelect: () => comparePath(path) },
			{ id: 'download', label: $_('lore_project.download_file'), icon: 'download', onSelect: () => void download(path) },
			{ id: 'link', label: $_('lore_project.copy_file_link'), icon: 'link', onSelect: () => void copyToClipboard(`${serverUrl.replace(/\/$/, '')}/?${new URLSearchParams({ wabiNav: 'lore_file', channelId: channelKey, path })}`).catch(() => { error = $_('lore_project.copy_file_link_failed'); }) },
			copyPath,
			...(may.canLock ? [
				{ id: 'lock', label: locked ? $_('lore_project.unlock_file') : $_('lore_project.lock_file'), icon: locked ? 'lockOpen' as const : 'lock' as const, disabled: !!busy, onSelect: () => void run($_('lore_project.busy_updating_lock'), auth => locked ? unlockLoreFile(auth, channelId, path) : lockLoreFile(auth, channelId, path)) }
			] : []),
			...(may.canStage ? [
				{ id: 'sep', type: 'separator' as const, label: '' },
				{ id: 'delete', label: $_('lore_project.delete_file_action'), icon: 'trash' as const, danger: true, onSelect: () => askToRemove('file', path) }
			] : [])
		];
	}
</script>

<section class="lore-workbench" aria-label={$_('lore_project.workspace_label', { values: { project: projectName } })}>
	<LoadLine active={loading || !!busy} label={busy || $_('lore_project.loading_repo')} class="lw-load" />
	{#if repo || !compactHeader}
	<header class="lw-toolbar">
		{#if !compactHeader}
			<div class="lw-name">
				{#if onSelectProject && projects.length > 1}<Select ariaLabel={$_('lore_project.switch_project')} value={channelKey} options={projects.map(project => ({ value: project.id, label: project.name }))} disabled={!!busy} controlled onchange={(id) => void chooseProject(id)} />{:else}<h1 title={repo?.repoName}>{projectName}</h1>{/if}
			</div>
		{/if}
		{#if repo}
			<div class="lw-tools">
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" title={$_('lore_project.tool_get')} onclick={() => { navigate('changes'); pullRequest++; }}><Icon name="download" size={16} /><span>{$_('lore_project.tool_get')}</span>{#if counts.incoming}<b class="w-count">{counts.incoming}</b>{/if}</button>
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" title={$_('lore_project.tool_publish')} disabled={!may.canStage} onclick={() => navigate('changes')}><Icon name="upload" size={16} /><span>{$_('lore_project.tool_publish')}</span>{#if counts.outgoing}<b class="w-count">{counts.outgoing}</b>{/if}</button>
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" title={$_('lore_project.tool_branch')} disabled={!may.canBranch} onclick={openBranchForm}><Icon name="branch" size={16} /><span>{$_('lore_project.tool_branch')}</span></button>
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" title={$_('lore_project.tool_zip')} disabled={!!busy} onclick={() => void run($_('lore_project.busy_prepare_download'), auth => downloadLoreProject(auth, channelId))}><Icon name="folder" size={16} /><span>{$_('lore_project.tool_zip')}</span></button>
			</div>
		{/if}
		<div class="lw-state">
			{#if repo}<span class="lw-on"><Icon name="branch" size={14} />{currentBranch}{#if readOnly}{' · '}{$_('lore_project.read_only_mirror')}{/if}</span>{/if}
			<span class="lw-service" title={$_('lore_project.service_title')}><span class="w-dot {health === 'ok' ? 'w-dot--ok' : health === 'checking' ? 'w-dot--off' : 'w-dot--danger'}"></span><span>{health === 'ok' ? $_('lore_project.service_online') : health === 'checking' ? $_('lore_project.service_checking') : $_('lore_project.service_unavailable')}</span></span>
			{#if repo && tab === 'files'}<button type="button" class="w-ibtn w-ibtn--sm" aria-pressed={fileTreeVisible} aria-label={$_('lore_project.file_browser_aria')} title={$_('lore_project.file_browser_aria')} onclick={() => fileTreeVisible = !fileTreeVisible}><Icon name="sidebarLeft" size={16} /></button>{/if}
			<button type="button" class="w-ibtn w-ibtn--sm" disabled={loading} onclick={() => { void reload(); void refreshHealth(); }} aria-label={$_('lore_project.tool_refresh')} title={$_('lore_project.tool_refresh')}><Icon name="refresh" size={16} /></button>
			{#if may.canStage && tab === 'files'}<Menu class="w-btn w-btn--primary w-btn--sm" label={$_('lore_project.add_files')} align="end" items={addItems}><Icon name="plus" size={16} />{$_('lore_project.add_files')}</Menu>{/if}
		</div>
	</header>
	{/if}
	{#if !repo}
		<div class="lw-start">
			{#if error}<Notice title={error} onretry={() => { void reload(); void refreshHealth(); }} retryLabel={$_('common.retry')} />{/if}
			{#if !loading && !loadFailed}
				<EmptyState icon="box" title={$_('lore_project.connect_project')} text={$_('lore_project.connect_body')}>
					{#snippet actions()}{#if may.canCommit}
						<button type="button" class="w-btn w-btn--primary" disabled={!!busy} onclick={() => void run($_('lore_project.busy_creating_repo'), async auth => { await createLoreRepo(auth, channelId, projectName); })}>{$_('lore_project.create_repository')}</button>
						<button type="button" class="w-btn" onclick={() => showConnect = true}>{$_('lore_project.link_import')}</button>
					{/if}{/snippet}
				</EmptyState>
			{/if}
		</div>
	{:else}
	<div class="lw-shell">
	<nav class="lw-side" aria-label={$_('lore_project.project_sections')}>
		{#each SECTIONS as section (section.id)}
			<button type="button" class="lw-side-item" class:lw-side-item--gap={section.id === 'review'} aria-current={tab === section.id ? 'page' : undefined} onclick={() => { if (section.id === 'history') historyPath = ''; navigate(section.id); }}><Icon name={section.icon} size={16} /><span>{section.label}</span>{#if section.count}<b class="w-count">{section.count}</b>{/if}</button>
		{/each}
		{#if !isGuestAccount($currentUser)}<button type="button" class="lw-side-item" onclick={() => showTokens = true}><Icon name="key" size={16} /><span>{$_('lore_project.side_command_line')}</span></button>{/if}
		<div class="lw-branches">
			<h2 class="w-kicker">{$_('lore_project.side_branches')}</h2>
			<ul>{#each workBranches.length ? workBranches : [{ name: currentBranch }] as item (item.name)}<li class:is-current={item.name === currentBranch} aria-current={item.name === currentBranch ? 'true' : undefined}><Icon name={item.name === currentBranch ? 'check' : 'branch'} size={14} /><span title={item.name}>{item.name}</span></li>{/each}</ul>
		</div>
	</nav>
	<div class="lw-main">
		{#if error}<Notice class="lw-bar" title={error} onretry={() => void reload()} retryLabel={$_('common.retry')} />{/if}
		{#if notice}<Notice class="lw-bar" tone="info" title={notice} ondismiss={() => notice = ''} dismissLabel={$_('common.dismiss')} />{/if}
		{#if counts.incoming || counts.conflicts}
			<Notice class="lw-bar" tone={counts.conflicts ? 'warn' : 'info'} title={$_('lore_project.incoming_summary', { values: { incoming: counts.incoming, conflicts: counts.conflicts } })}>
				{#snippet actions()}{#if tab !== 'changes'}<button type="button" class="w-btn w-btn--sm" onclick={() => navigate('changes')}>{$_('lore_project.review_changes')}</button>{/if}{/snippet}
			</Notice>
		{/if}

		<!-- Stable mounts retain editor state, tree expansion and the local detection lease. -->
		<section hidden={tab !== 'files'} class="lw-panel lw-files" aria-label={$_('lore_project.repository_files')}>
			<div class="lw-file-layout">
				<aside class="lw-tree" hidden={!fileTreeVisible} aria-label={$_('lore_project.file_browser_aria')}><LoreFileTree {files} {selectedPath} loading={loading && !files.length} onSelect={() => {}} onOpen={openFile} onContextMenu={(path, event, folder = false) => { event.preventDefault(); contextTarget = { path, folder, x: event.clientX, y: event.clientY }; }} /></aside>
				<div class="lw-preview">
					{#if selectedPath}
						{#snippet fileActions()}<Menu class="w-ibtn w-ibtn--sm" label={$_('lore_project.file_actions')} triggerLabel={$_('lore_project.file_actions')} align="end" heading={selectedPath} items={fileItems(selectedPath!)}><Icon name="more" size={16} /></Menu>{/snippet}
						{#if stalePreview}<Notice class="lw-bar" tone="info" title={$_('lore_project.newer_version')} onretry={() => void openFile(selectedPath!)} retryLabel={$_('lore_project.reload_preview')} />{/if}
						{#if fileError}<Notice class="lw-bar" title={fileError} onretry={() => void openFile(selectedPath!)} retryLabel={$_('lore_project.retry_preview')} />{/if}
						{#if selectedMedia && ['audio', 'video'].includes(previewKind(selectedPath))}
							<div class="lw-media"><header><h2>{selectedPath.split('/').pop()}</h2><button type="button" class="w-btn w-btn--sm" onclick={() => void download(selectedPath!)}>{$_('lore_project.download_file')}</button>{@render fileActions()}</header>{#if previewKind(selectedPath) === 'audio'}<audio controls src={selectedMedia}></audio>{:else}<video controls src={selectedMedia}><track kind="captions" /></video>{/if}</div>
						{:else}{#key previewKey}<LoreFileViewer highlightLines={linkedLines} onLinkLines={copyLineLink} filePath={selectedPath} fileContent={selectedContent} fileInfo={selectedFile} loading={fileLoading} mediaUrl={selectedMedia} canEdit={may.canStage} token={getAuthToken(serverUrl) ?? undefined} {channelId} onClose={closeFile} onSaved={() => void reload()} onDirtyChange={(value) => fileDirty = value} actions={fileActions} />{/key}{/if}
					{:else}<EmptyState icon="file" title={$_('lore_project.choose_file')} text={$_('lore_project.choose_file_body')} />{/if}
				</div>
			</div>
		</section>
		{#if localOpened}<section class="lw-panel lw-scroll" hidden={tab !== 'changes'} aria-label={$_('lore_project.local_changes')}>{#if accountId}<LoreLocalChanges channelId={channelKey} {projectName} {serverUrl} {accountId} onCounts={(value) => counts = value} {pullRequest} onView={(path) => void openFile(path)} canCommit={may.canCommit} mayPublish={may.canStage} />{:else}<p class="lw-note">{$_('lore_project.sign_in_local')}</p>{/if}</section>{/if}
		{#if historyOpened}<section class="lw-panel" hidden={tab !== 'history'} aria-label={$_('lore_project.repository_history')}>{#if historyPath}<LoreHistoryBrowser {revisions} {files} {channelId} getToken={token} isActive={active} initialPath={historyPath} onBack={() => historyPath = ''} />{:else}<LoreCommitLog {revisions} {feed} {feedError} focus={commitFocus} branch={currentBranch} {channelId} getToken={token} isActive={active} onOpenFile={(path) => void openFile(path)} onFileHistory={comparePath} />{/if}</section>{/if}

		<section class="lw-panel lw-scroll" hidden={tab !== 'review'} aria-label={$_('lore_project.review_queue')}><div class="lw-page">
			<h2>{$_('lore_project.tab_review')}</h2>
			{#if reviewQueue.length}
				<p class="lw-lead">{$_('lore_project.review_intro')}</p>
				<ul class="lw-queue">
					{#each reviewQueue as branch (branch.name)}
						<li><div><strong>{branch.name.replace(/^uploads\//, '')}</strong><span class="lw-fact">{branch.name}</span></div>
							{#if may.canApprove}<div class="lw-acts"><button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={!!busy} onclick={() => void decide(branch.name, 'reject')}>{$_('lore_project.reject')}</button><button type="button" class="w-btn w-btn--sm" disabled={!!busy} onclick={() => void decide(branch.name, 'approve')}>{$_('lore_project.approve')}</button></div>{:else}<span class="lw-fact">{$_('lore_project.awaiting_review')}</span>{/if}
						</li>
					{/each}
				</ul>
			{:else}<p class="lw-lead"><strong>{$_('lore_project.no_uploads')}.</strong>{' '}{repo.auto_branch_on_upload ? $_('lore_project.review_new_uploads') : $_('lore_project.review_optional')}</p>{/if}
		</div></section>

		<section class="lw-panel lw-scroll" hidden={tab !== 'settings'} aria-label={$_('lore_project.project_settings')}><div class="lw-page">
			<header class="lw-page-head"><h2>{$_('lore_project.project_settings')}</h2>{#if may.canManageRoles}<Segmented mode="pressed" label={$_('lore_project.settings_sections')} options={[{ value: 'general', label: $_('lore_project.general_workflow') }, { value: 'permissions', label: $_('lore_project.permissions') }]} value={settingsSection} controlled onchange={(next) => void settingsPane(next as 'general' | 'permissions')} />{/if}</header>
			{#if settingsSection === 'permissions'}<LoreRolesAdmin onDirtyChange={(value) => permissionDirty = value} />{:else}
				<section class="lw-set"><h3>{$_('lore_project.repository_heading')}</h3><div>
					<dl><dt>{$_('messages.viewer.details_name')}</dt><dd>{repo.repoName}</dd><dt>{$_('lore_project.channel_label')}</dt><dd>{projectName}</dd><dt>{$_('settings.tabs.storage')}</dt><dd>{readOnly ? $_('lore_project.read_only_external') : $_('lore_project.versioned_repo')}</dd>{#if repo.imported_from}<dt>{$_('lore_project.imported_from')}</dt><dd>{repo.imported_from}</dd>{/if}</dl>
				</div></section>
				<section class="lw-set"><h3>{$_('lore_project.review_policy')}</h3><div>
					<label class="w-choice"><input class="w-check" type="checkbox" checked={reviewDraft ?? !!repo.auto_branch_on_upload} disabled={!may.canManage || readOnly || !!busy} onchange={(event) => reviewDraft = event.currentTarget.checked} /><span>{$_('lore_project.require_review')}</span></label>
					<p>{$_('lore_project.review_policy_help')}</p>
					{#if reviewDirty}<div class="lw-acts"><button type="button" class="w-btn w-btn--sm w-btn--primary" disabled={!may.canManage || !!busy} onclick={() => void run($_('lore_project.busy_saving_policy'), async auth => { await updateLoreRepoSettings(auth, channelId, { auto_branch_on_upload: !!reviewDraft }); if (active()) reviewDraft = null; })}>{$_('lore_project.save_policy')}</button><button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={!!busy} onclick={() => reviewDraft = null}>{$_('common.cancel')}</button></div>{/if}
				</div></section>
				<section class="lw-set"><h3>{$_('lore_project.on_this_computer')}</h3><div><p>{$_('lore_project.on_computer_body')}</p><div class="lw-acts"><button type="button" class="w-btn w-btn--sm" onclick={() => navigate('changes')}>{$_('lore_project.manage_local_folder')}</button></div></div></section>
				{#if !preview && !readOnly && $currentUser?.highestRole === 'owner'}<LoreGitBackup {channelId} getToken={() => getAuthToken(serverUrl)} onrestored={() => void reload()} />{/if}
				{#if may.canManage}<section class="lw-set"><h3>{$_('lore_project.danger_zone')}</h3><div><p>{$_('lore_project.danger_body')}</p><div class="lw-acts"><button type="button" class="w-btn w-btn--sm" disabled={!!busy} onclick={() => askToRemove('detach', repo!.repoName)}>{$_('lore_project.detach_repo')}</button><button type="button" class="w-btn w-btn--sm w-btn--danger" disabled={!!busy} onclick={() => askToRemove('delete', repo!.repoName)}>{$_('lore_project.delete_repo')}</button></div></div></section>{/if}
			{/if}
		</div></section>
		{#if tab === 'timeline'}<section class="lw-panel lw-scroll"><div class="lw-page"><h2>{$_('whats_new.title')}</h2><LoreWhatsNew {revisions} feed={feed ?? []} {feedError} {files} {channelId} {seen} {me} mirror={readOnly} getToken={token} isActive={active} onOpenCommit={openCommit} /></div></section>{/if}
	</div>
	</div>
	{/if}
	<input class="sr-only" tabindex="-1" type="file" multiple bind:this={uploadInput} onchange={(event) => queueFiles(event, false)} aria-label={$_('lore_project.choose_files_aria')} />
	<input class="sr-only" tabindex="-1" type="file" multiple webkitdirectory bind:this={folderInput} onchange={(event) => queueFiles(event, true)} aria-label={$_('lore_project.choose_folder_aria')} />

	{#if queue.length}
		<LoreDialog title={$_('lore_project.upload_dialog_title')} busy={!!busy} onClose={() => queue = []}>
			<p>{$_('lore_project.upload_note', { values: { target: repo?.auto_branch_on_upload ? $_('lore_project.target_review') : $_('lore_project.target_server') } })}</p>
			<label>{$_('lore_project.destination_folder')}<input class="w-field" bind:value={destination} disabled={!!busy} placeholder="uploads" /></label>
			<label>{$_('lore_project.change_summary')}<input class="w-field" bind:value={uploadSummary} disabled={!!busy} maxlength="2000" /></label>
			<ul class="lore-uploads">{#each queue as file}<li><span>{file.webkitRelativePath || file.name}</span><small>{formatBytes(file.size)}</small></li>{/each}</ul>
			{#if error}<Notice title={error} />{/if}
			<p>{$_('lore_project.existing_paths')}</p>
			{#snippet footer()}
				{#if busy}<span role="status">{$_('lore_project.uploading_progress', { values: { progress: uploadProgress } })}</span><button type="button" class="w-btn" onclick={() => cancelUpload = true}>{$_('lore_project.stop_after_file')}</button>
				{:else}<button type="button" class="w-btn w-btn--quiet" onclick={() => queue = []}>{$_('common.cancel')}</button><button type="button" class="w-btn w-btn--primary" disabled={!uploadSummary.trim()} onclick={() => void uploadSelection()}>{$_('chat.upload.upload_files_many', { values: { count: queue.length } })}</button>{/if}
			{/snippet}
		</LoreDialog>
	{/if}
	{#if createOpen}
		<LoreDialog title={$_('lore_project.new_text_file_title')} busy={!!busy} onClose={() => createOpen = false}>
			<label>{$_('lore_project.start_from')}<Select ariaLabel={$_('lore_project.start_from')} placeholder={$_('lore_project.custom_text_file')} value={starterChosen} disabled={!!busy} options={starters.map((starter, index) => ({ value: String(index), label: starterLabel(starter.name) }))} onchange={(value) => { starterChosen = value; const starter = starters[Number(value)]; if (starter) { newPath = starter.path; newText = starter.text; } }} /></label>
			<label>{$_('lore_project.repository_path')}<input class="w-field" bind:value={newPath} disabled={!!busy} /></label>
			<label>{$_('lore_project.starter_content')}<textarea class="w-field" bind:value={newText} rows="8" disabled={!!busy}></textarea></label>
			{#if error}<Notice title={error} />{/if}
			{#snippet footer()}<button type="button" class="w-btn w-btn--quiet" onclick={() => createOpen = false} disabled={!!busy}>{$_('common.cancel')}</button><button type="button" class="w-btn w-btn--primary" disabled={!!busy || !newPath.trim()} onclick={() => void run($_('lore_project.busy_creating_file'), async auth => { const path = uploadPath(newPath.trim(), '', ''); await uploadLoreFile(auth, channelId, path, newText, `Create ${path}`, null); if (active()) createOpen = false; })}>{$_('lore_project.create_revision')}</button>{/snippet}
		</LoreDialog>
	{/if}
	{#if branchOpen}
		<LoreDialog title={$_('lore_project.create_branch_title')} busy={!!busy} onClose={() => branchOpen = false}>
			<p>{$_('lore_project.branch_help')}</p>
			<label>{$_('lore_project.branch_name')}<input class="w-field" bind:value={newBranch} disabled={!!busy} /></label>
			<label>{$_('lore_project.from_branch')}<Select ariaLabel={$_('lore_project.from_branch')} bind:value={branchFrom} disabled={!!busy} options={branches.map(branch => ({ value: branch.name, label: branch.name }))} /></label>
			{#if error}<Notice title={error} />{/if}
			{#snippet footer()}<button type="button" class="w-btn w-btn--quiet" disabled={!!busy} onclick={() => branchOpen = false}>{$_('common.cancel')}</button><button type="button" class="w-btn w-btn--primary" disabled={!!busy || !newBranch.trim() || !branchFrom} onclick={() => void run($_('lore_project.busy_creating_branch'), async auth => { await createLoreBranch(auth, channelId, newBranch.trim(), branchFrom); if (active()) branchOpen = false; })}>{$_('lore_project.create_branch')}</button>{/snippet}
		</LoreDialog>
	{/if}
	{#if confirmation}
		<LoreDialog title={confirmation.kind === 'file' ? $_('lore_project.delete_file_title') : confirmation.kind === 'detach' ? $_('lore_project.detach_title') : $_('lore_project.delete_repo_title')} busy={!!busy} onClose={() => confirmation = null}>
			<p>{confirmation.kind === 'file' ? $_('lore_project.delete_file_body') : confirmation.kind === 'detach' ? $_('lore_project.detach_body') : $_('lore_project.delete_repo_body')}</p>
			<p><strong>{confirmation.path}</strong></p>
			<label>{$_('lore_project.type_to_confirm', { values: { name: confirmation.expected } })}<input class="w-field" bind:value={confirmationText} disabled={!!busy} autocomplete="off" /></label>
			{#if error}<Notice title={error} />{/if}
			{#snippet footer()}<button type="button" class="w-btn w-btn--quiet" disabled={!!busy} onclick={() => confirmation = null}>{$_('common.cancel')}</button><button type="button" class="w-btn w-btn--danger" disabled={!!busy || confirmationText !== confirmation?.expected} onclick={() => void executeConfirmation()}>{confirmation?.kind === 'detach' ? $_('lore_project.detach_confirm') : $_('lore_project.delete_confirm')}</button>{/snippet}
		</LoreDialog>
	{/if}
	<ContextMenu open={!!contextTarget} anchor={contextTarget ? { left: contextTarget.x, top: contextTarget.y, right: contextTarget.x, bottom: contextTarget.y } : null} items={contextTarget ? fileItems(contextTarget.path, contextTarget.folder) : []} ariaLabel={$_('lore_project.file_actions')} headerLabel={contextTarget?.path ?? null} onClose={() => contextTarget = null} />
	{#if showConnect}<LoreConnectModal channelId={channelKey} onConnected={() => { showConnect = false; void reload(); void refreshHealth(); }} onClose={() => showConnect = false} />{/if}
	{#if showTokens}<LoreConnectPanel {channelKey} repoId={channelId} repoName={repo?.repoName ?? null} mayMakeKey={may.canMakeKey} onclose={() => showTokens = false} />{/if}
</section>
