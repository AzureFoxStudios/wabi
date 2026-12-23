<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { currentChannel } from '$lib/channelStore';
	import { getAuthToken } from '$lib/authSession';
	import { loreRepo, loreFiles, loadLoreRepo } from '$lib/loreStore';
	import { currentUser } from '$lib/socket';
	import { isGuestAccount } from '$lib/guestAccount';
	import { guestMayChangeLoreFiles } from '$lib/lore/guestLoreAccess';
	import { confirmAction } from '$lib/confirm';
	import { askBeforeLeaving } from '$lib/windowing/panelLeave';
	import { fetchLoreGuestAccess, getSignedLoreUrl, parseLoreChannelId, type LoreFileInfo } from '$lib/api/lore';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import LoreFileTree from './LoreFileTree.svelte';
	import LoreFileViewer from './LoreFileViewer.svelte';

	let selectedPath = $state<string | null>(null);
	let fileContent = $state<string | null>(null);
	let fileInfo = $state<LoreFileInfo | null>(null);
	let loading = $state(false);
	let loadingFile = $state(false);
	/** The project the open file is from: the channel beside this panel may change meanwhile. */
	let fileChannel = $state<number | undefined>();
	let dirty = $state(false);
	const mayDiscard = () => confirmAction({ title: $_('lore_viewer.discard_confirm'), confirm: $_('common.discard'), cancel: $_('common.cancel'), danger: true });
	askBeforeLeaving({ dirty: () => dirty, ask: mayDiscard });

	let channelId = $derived(parseLoreChannelId($currentChannel));
	/** Asked for guests only: null until the server answered. */
	let guestFiles = $state<boolean | null>(null);
	$effect(() => {
		const auth = isGuestAccount($currentUser) ? getAuthToken() : null;
		if (auth) void fetchLoreGuestAccess(auth).then((allowed) => { guestFiles = allowed; });
	});

	async function refresh() {
		if (!channelId) return;
		loading = true;
		try {
			await loadLoreRepo();
		} catch {
			// repo may not exist yet — stores stay empty, empty state shows
		} finally {
			loading = false;
		}
	}

	async function handleSelect(path: string) {
		if (dirty && (path === selectedPath || !(await mayDiscard()))) return;
		selectedPath = path;
		fileChannel = channelId ?? undefined;
		fileInfo = $loreFiles.find((f) => f.path === path) || null;
		fileContent = null;
		loadingFile = true;
		const token = getAuthToken();
		if (!token) {
			loadingFile = false;
			return;
		}
		try {
			const url = await getSignedLoreUrl(token, channelId, path);
			const res = await fetch(url);
			if (res.ok) fileContent = await res.text();
		} catch {
			fileContent = null;
		} finally {
			loadingFile = false;
		}
	}

	function handleOpen(path: string) {
		// In the compact panel, open = show the file (same as select).
		void handleSelect(path);
	}

	function handleContextMenu(_path: string, _event: MouseEvent) {
		// Context menu lives in the center-stage channel shell; panel is read-only.
	}

	onMount(() => {
		void refresh();
	});
</script>

{#if channelId}
	<div class="lore-code-panel">
		<LoadLine active={loading} label={$_('lcode.loading')} class="code-load" />
		{#if $loreRepo}
			<header>
				<span title={$loreRepo.repoName}>{$loreRepo.repoName}</span>
				<button type="button" class="w-ibtn w-ibtn--sm" disabled={loading} onclick={() => void refresh()} aria-label={$_('lcode.refresh_title')} title={$_('lcode.refresh_title')}><Icon name="refresh" size={16} /></button>
			</header>
			<div class="panel-tree"><LoreFileTree files={$loreFiles} {selectedPath} {loading} onSelect={handleSelect} onOpen={handleOpen} onContextMenu={handleContextMenu} /></div>
			{#if selectedPath}
				<div class="panel-viewer">
					{#key selectedPath}<LoreFileViewer filePath={selectedPath} fileContent={loadingFile ? null : fileContent} {fileInfo} loading={loadingFile} onClose={() => { selectedPath = null; fileContent = null; }} canEdit={guestMayChangeLoreFiles($currentUser, guestFiles)} onDirtyChange={(value) => { dirty = value; }} token={getAuthToken() ?? undefined} channelId={fileChannel} onSaved={() => { void refresh(); }} />{/key}
				</div>
			{/if}
		{:else if !loading}<div class="none"><EmptyState icon="box" as="h3" title={$_('lcode.empty')} /></div>{/if}
	</div>
{/if}

<style>
	.lore-code-panel { position: relative; display: flex; flex-direction: column; height: 100%; min-height: 0; }
	.lore-code-panel > :global(.code-load) { position: absolute; z-index: 1; inset: 0 0 auto; }
	header { display: flex; flex: none; align-items: center; gap: 8px; height: 40px; padding: 0 12px 0 20px; border-bottom: var(--w-bw) solid var(--w-line); }
	header span { flex: 1; min-width: 0; overflow: hidden; color: var(--w-mute); font: var(--w-t-mono); text-overflow: ellipsis; white-space: nowrap; }
	.panel-tree { flex: 1 1 45%; min-height: 0; overflow: hidden; }
	.panel-viewer { flex: 1 1 55%; min-height: 0; overflow: hidden; border-top: var(--w-bw) solid var(--w-line); }
	.none { padding: 24px 20px; }
</style>
