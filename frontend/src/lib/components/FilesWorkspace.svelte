<script lang="ts">
	/**
	 * Files (design contract §7.23 row A, §7.11 rows, §7.16 states, §8.12 phone). Sibling of Notes:
	 * a list beside a page, one primary action in the masthead, no second header band.
	 *
	 * - Row A is the masthead's (setStageHeader): "Files", a tag only for the exceptional state
	 *   (a read-only mirror) and the one primary action, Upload. Nothing in this page repeats it.
	 * - Browsing is a folder at a time with a breadcrumb, not a nested tree: the folder you are
	 *   looking at is the folder Upload and drag-and-drop write to, so the destination is never
	 *   a guess, and a phone gets one level per screen instead of indentation eating the width.
	 * - One scope control. The space picker also holds "All spaces"; the search field follows it
	 *   (instant in a space, Enter across spaces, as before).
	 * - The preview is a page, not a box in a box. Below 640px the list and the preview take turns
	 *   (Back returns to the list with its scroll and search kept).
	 * - Every async surface has a loading, empty and error state where the action happened. The
	 *   session's raw error text goes to the console through Notice, never onto the screen.
	 * - Role tokens only (--w-*), kit classes and the Icon registry; no emoji or text glyphs.
	 */
	import { onDestroy } from 'svelte';
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import { currentChannel, channels, currentUser, type Channel } from '$lib/socket';
	import { getAuthToken } from '$lib/authSession';
	import { loreControls } from '$lib/lore/loreAccess';
	import { myLoreAccess } from '$lib/lore/myLoreAccess';
	import { parseLoreChannelId, type LoreRepo, type LoreFileInfo } from '$lib/api/lore';
	import {
		createFilesWorkspaceSession,
		summarizeUploads,
		type SpaceRepo,
		type SearchResult,
		type PreviewKind,
		type UploadJob,
		type UploadStatus
	} from '$lib/filesWorkspaceSession';
	import {
		buildTree,
		collapseCrumbs,
		crumbs as crumbsOf,
		fileGlyph,
		folderNodes,
		nearestFolder,
		parentFolder,
		searchFiles,
		splitPath
	} from '$lib/filesBrowse';
	import { listIsAbout } from '$lib/fileSearch';
	import { formatBytes } from '$lib/lore/workspacePresentation';
	import { setStageHeader, clearStageHeader, type StageHeaderAction, type StageHeaderInput } from '$lib/stageHeader';
	import { isMobile } from '$lib/layoutStoreStates';
	import type { IconName } from './ui/icons';
	import Icon from './ui/Icon.svelte';
	import EmptyState from './ui/EmptyState.svelte';
	import LoadLine from './ui/LoadLine.svelte';
	import Notice from './ui/Notice.svelte';
	import Select, { type SelectOption } from './ui/Select.svelte';
	import Skeleton from './ui/Skeleton.svelte';
	import LoreFileViewer from './lore/LoreFileViewer.svelte';
	import { thing } from '$lib/context-menu/thing';
	import { openedThing, type Thing } from '$lib/context-menu/openThing';
	import { loreFileLink, openHere } from '$lib/context-menu/thingLinks';
	import { shareFile } from '$lib/context-menu/thingActs';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';

	// One mounted workspace owns one session: no shared module state, so two
	// mounted instances (or two servers/accounts) never exchange results.
	const session = createFilesWorkspaceSession();

	// Real store subscriptions. $derived(get(store)) reads a snapshot once and
	// never re-subscribes, so channel switches silently stopped working.
	let activeChannelId = $state<string>('');
	let allChannels = $state<Channel[]>([]);
	$effect(() => {
		const unActive = currentChannel.subscribe((v) => {
			activeChannelId = v;
		});
		const unAll = channels.subscribe((v) => {
			allChannels = v;
		});
		return () => {
			unActive();
			unAll();
		};
	});
	let loreChannels = $derived(allChannels.filter((c) => (c.type as string | undefined) === 'lore'));

	let spaces = $state<Record<number, SpaceRepo>>({});
	let spacesLoaded = $state(false);
	let spacesError = $state<string | null>(null);
	let spacesWarning = $state<string | null>(null);
	let files = $state<LoreFileInfo[]>([]);
	let loading = $state(false);
	let loadError = $state<string | null>(null);
	let previewPath = $state<string | null>(null);
	let previewName = $state('');
	let previewKind = $state<PreviewKind>('other');
	let previewUrl = $state<string | null>(null);
	let previewText = $state<string | null>(null);
	let previewInfo = $state<LoreFileInfo | null>(null);
	let previewLoading = $state(false);
	let previewError = $state<string | null>(null);
	let globalSearchResults = $state<SearchResult[]>([]);
	let globalSearchTotal = $state(0);
	let globalSearchLoading = $state(false);
	let globalSearchError = $state<string | null>(null);
	let globalSearchWarning = $state<string | null>(null);
	/** The text the matches from all spaces belong to; empty before a search. */
	let searched = $state('');
	let uploadJobs = $state<UploadJob[]>([]);

	$effect(() => {
		const unsubs = [
			session.spaces.subscribe((v) => {
				spaces = v;
			}),
			session.spacesLoaded.subscribe((v) => {
				spacesLoaded = v;
			}),
			session.spacesError.subscribe((v) => {
				spacesError = v;
			}),
			session.spacesWarning.subscribe((v) => {
				spacesWarning = v;
			}),
			session.files.subscribe((v) => {
				files = v;
			}),
			session.filesLoading.subscribe((v) => {
				loading = v;
			}),
			session.filesError.subscribe((v) => {
				loadError = v;
			}),
			session.previewPath.subscribe((v) => {
				previewPath = v;
			}),
			session.previewName.subscribe((v) => {
				previewName = v;
			}),
			session.previewKind.subscribe((v) => {
				previewKind = v;
			}),
			session.previewUrl.subscribe((v) => {
				previewUrl = v;
			}),
			session.previewText.subscribe((v) => {
				previewText = v;
			}),
			session.previewInfo.subscribe((v) => {
				previewInfo = v;
			}),
			session.previewLoading.subscribe((v) => {
				previewLoading = v;
			}),
			session.previewError.subscribe((v) => {
				previewError = v;
			}),
			session.searchResults.subscribe((v) => {
				globalSearchResults = v;
			}),
			session.searchTotal.subscribe((v) => {
				globalSearchTotal = v;
			}),
			session.searchLoading.subscribe((v) => {
				globalSearchLoading = v;
			}),
			session.searchError.subscribe((v) => {
				globalSearchError = v;
			}),
			session.searchWarning.subscribe((v) => {
				globalSearchWarning = v;
			}),
			session.uploadJobs.subscribe((v) => {
				uploadJobs = v;
			}),
			session.onRetired(() => {
				// Context/scope retirement empties the space map; drop the stale
				// selection so the auto-pick effect re-resolves once spaces reload.
				selectedChannelId = null;
				folder = '';
				searched = '';
			})
		];
		return () => {
			for (const un of unsubs) un();
		};
	});

	// Disposal revokes object URLs and fences late completions.
	$effect(() => {
		return () => {
			session.dispose();
		};
	});

	const ALL_SPACES = '__all__';
	const NARROW_BELOW = 640;

	let selectedChannelId = $state<number | null>(null);
	/** The folder being looked at inside the selected space ('' is the root). Upload writes here. */
	let folder = $state('');
	/** "All spaces" is a scope of the space picker; the selected space is kept for when you pick a result. */
	let scopeAll = $state(false);
	let query = $state('');
	const searchedThis = $derived(listIsAbout(query, searched));
	let isDragging = $state(false);
	let fileInput = $state<HTMLInputElement | null>(null);
	// Measured, like Notes: the stage can be narrower than the window (sidebar and dock). A guess
	// from the phone shell avoids a one-frame desktop layout on a phone before the first measure.
	let width = $state(get(isMobile) ? 390 : 1000);

	let narrow = $derived(width < NARROW_BELOW);
	let showPreview = $derived(previewPath !== null);

	let tree = $derived(buildTree(files));
	/** A reload can remove the folder you are in; fall back to the nearest one that still exists. */
	let currentFolder = $derived(nearestFolder(tree, folder));
	let rows = $derived(folderNodes(tree, currentFolder) ?? []);
	let trail = $derived(collapseCrumbs(crumbsOf(currentFolder)));
	let found = $derived(!scopeAll && query.trim() ? searchFiles(files, query) : null);

	let uploading = $derived(uploadJobs.some((j) => j.status === 'pending' || j.status === 'uploading'));
	let uploadSummary = $derived(summarizeUploads(uploadJobs));
	/** Only the parts that are not zero: "2 done", not "2 done · 0 need attention · 0 waiting". */
	let uploadSummaryText = $derived(
		(
			[
				['done', uploadSummary.done],
				['failed', uploadSummary.failed],
				['pending', uploadSummary.pending]
			] as const
		)
			.filter(([, count]) => count > 0)
			.map(([part, count]) => $_(`files_ws.sum_${part}`, { values: { count } }))
			.join(' · ')
	);

	let selectedSpace = $derived(selectedChannelId !== null ? spaces[selectedChannelId ?? -1] ?? null : null);
	let mirror = $derived(mirrorInfo(selectedSpace?.class));
	let isMirror = $derived(mirror !== null);
	let canUpload = $derived(spacesLoaded && !spacesError && selectedChannelId !== null && !scopeAll && loreControls($myLoreAccess, $currentUser, { mirror: isMirror }).canStage);

	let spaceOptions = $derived(
		Object.values(spaces)
			.sort((a, b) => a.channelName.localeCompare(b.channelName))
			.map((s) => ({ id: s.channelId, name: s.channelName }))
	);
	let scopeOptions = $derived<SelectOption[]>([
		...spaceOptions.map((o) => ({ value: String(o.id), label: o.name })),
		...(spaceOptions.length > 1 ? [{ value: ALL_SPACES, label: $_('files_ws.all_spaces'), hint: $_('files_ws.all_spaces_hint'), icon: 'search' as const }] : [])
	]);
	let scopeValue = $derived(scopeAll ? ALL_SPACES : selectedChannelId === null ? '' : String(selectedChannelId));
	let rootName = $derived(selectedSpace?.channelName ?? '');

	let previewSize = $derived(previewInfo?.size ?? files.find((f) => f.path === previewPath)?.size ?? null);
	let previewMeta = $derived(
		[previewPath ? parentFolder(previewPath) : '', previewSize !== null ? formatBytes(previewSize) : ''].filter(Boolean).join(' · ')
	);

	/** Read the mirror payload off a space's class field (`class: { mirror: {...} }`). */
	function mirrorInfo(cls: LoreRepo['class'] | undefined | null): { host: string } | null {
		if (cls && typeof cls === 'object' && 'mirror' in cls) {
			const upstream = (cls as { mirror?: { upstream_url?: string } }).mirror?.upstream_url;
			if (upstream) {
				let host = upstream;
				try {
					host = new URL(upstream.includes('://') ? upstream : `https://${upstream}`).hostname;
				} catch {
					// Keep the raw URL when it doesn't parse.
				}
				return { host };
			}
			return { host: $_('files_ws.remote_source') };
		}
		return null;
	}

	// ---- row A (masthead): Files · [Mirror of host] · Upload ----
	const HEADER_OWNER = 'files-workspace';
	const headerActions = $derived<StageHeaderAction[]>(
		canUpload
			? [
					{
						id: 'upload',
						label: uploading ? $_('files_ws.uploading') : $_('files_ws.upload'),
						// The visible words change while it stays the same control; its name stays "Upload".
						accessibleName: $_('files_ws.upload'),
						icon: 'upload',
						variant: 'primary',
						iconOnly: $isMobile,
						onSelect: () => fileInput?.click()
					}
				]
			: []
	);
	const headerScope = $derived<StageHeaderInput['scope']>(
		isMirror && mirror
			? { label: $_('files_ws.mirror_of', { values: { host: mirror.host } }), title: $_('files_ws.mirror_read_only') }
			: undefined
	);
	$effect(() => {
		setStageHeader(HEADER_OWNER, { view: 'files', title: $_('places.files'), scope: headerScope, actions: headerActions });
	});
	onDestroy(() => clearStageHeader(HEADER_OWNER));

	function reloadSpaces() {
		void session.loadSpaces(loreChannels.map((c) => ({ id: c.id, name: c.name })));
	}

	$effect(() => {
		const refs = loreChannels.map((c) => ({ id: c.id, name: c.name }));
		void session.loadSpaces(refs);
	});

	$effect(() => {
		if (!spacesLoaded) return;
		if (selectedChannelId !== null) return;
		const numeric = parseLoreChannelId(activeChannelId);
		if (numeric !== null && spaces[numeric]) {
			selectedChannelId = numeric;
		} else {
			const keys = Object.keys(spaces);
			selectedChannelId = keys.length ? Number(keys[0]) : null;
		}
	});

	$effect(() => {
		const id = selectedChannelId;
		if (id !== null) void session.loadFiles(id);
	});

	function reloadFiles() {
		if (selectedChannelId !== null) void session.loadFiles(selectedChannelId);
	}

	/** Cross-space file search (Enter to run). Partial results are kept with an honest warning. */
	function searchAcrossSpaces(): void {
		searched = query.trim();
		void session.searchSpaces(searched, Object.values(spaces));
	}

	function clearGlobalSearch() {
		searched = '';
		void session.searchSpaces('', []);
	}

	function onScope(value: string) {
		if (value === ALL_SPACES) {
			scopeAll = true;
			// Widening a search you already typed runs it, so the click is the whole gesture.
			if (query.trim()) searchAcrossSpaces();
			return;
		}
		const id = Number(value);
		scopeAll = false;
		clearGlobalSearch();
		if (Number.isFinite(id) && id !== selectedChannelId) {
			selectedChannelId = id;
			folder = '';
			session.closePreview();
		}
	}

	function onSearchKey(event: KeyboardEvent) {
		if (event.key === 'Enter' && scopeAll) {
			event.preventDefault();
			searchAcrossSpaces();
		} else if (event.key === 'Escape' && query) {
			event.preventDefault();
			clearQuery();
		}
	}

	function clearQuery() {
		query = '';
		if (scopeAll) clearGlobalSearch();
	}

	function clearPreview() {
		session.closePreview();
	}

	function openFolder(path: string) {
		folder = path;
	}

	/** `size` is passed for a result from another space, whose list this page has not loaded. */
	function openFile(path: string, channelId = selectedChannelId, size?: number) {
		if (channelId === null) return;
		void session.openPreview(channelId, path, size === undefined ? files : [{ path, size }]);
	}

	function openResult(result: SearchResult) {
		selectedChannelId = result.channelId;
		scopeAll = false;
		query = '';
		folder = parentFolder(result.path);
		clearGlobalSearch();
		openFile(result.path, result.channelId, result.size);
	}

	function downloadFile(path: string) {
		if (selectedChannelId === null) return;
		void session.download(selectedChannelId, path);
	}

	const fileLink = (path: string, channelId = selectedChannelId) =>
		(channelId !== null && loreFileLink(spaces[channelId]?.channelKey ?? '', path)) || undefined;

	const fileThing = (path: string, open: () => void, channelId = selectedChannelId): Thing => ({
		kind: 'file',
		title: splitPath(path).name,
		actions: () => channelId === null ? {} : {
			open,
			href: fileLink(path, channelId),
			share: shareFile(splitPath(path).name, () => session.read(channelId, path)),
			download: () => session.download(channelId, path)
		}
	});

	const folderThing = (path: string, name: string): Thing => ({
		kind: 'folder',
		title: name,
		actions: () => ({
			open: () => openFolder(path),
			own: canUpload ? [{ id: 'upload', label: $_('files_ws.upload_here'), icon: 'upload', onSelect: () => { openFolder(path); fileInput?.click(); } }] : []
		})
	});

	/** Batched uploads keep the existing server contract (incl. post-batch reload). */
	function handleUploadFiles(fileList: File[]) {
		const channelId = selectedChannelId;
		if (channelId === null || scopeAll) return;
		void session.startUploads(channelId, currentFolder, fileList, { readOnly: isMirror });
	}

	function onFileInput(event: Event) {
		const input = event.target as HTMLInputElement;
		const list = input?.files ? Array.from(input.files) : [];
		input.value = '';
		if (list.length) handleUploadFiles(list);
	}

	let canDrop = $derived(canUpload);

	function onDragOver(e: DragEvent) {
		if (!canDrop) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
		isDragging = true;
	}

	function onDragLeave(e: DragEvent) {
		// Moving over a child fires dragleave on the list; only leaving the list itself ends the drag.
		if (e.currentTarget instanceof Node && e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
		isDragging = false;
	}

	function onDrop(e: DragEvent) {
		e.preventDefault();
		isDragging = false;
		if (!canDrop) return;
		const list = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
		if (list.length) handleUploadFiles(list);
	}

	const itemsLabel = (count: number) => $_(count === 1 ? 'files_ws.items_one' : 'files_ws.items_many', { values: { count } });
	const matchesLabel = (shown: number, total: number) =>
		total > shown
			? $_('files_ws.matches_capped', { values: { shown, total } })
			: $_(total === 1 ? 'files_ws.matches_one' : 'files_ws.matches_many', { values: { count: total } });

	const JOB_GLYPH: Record<UploadStatus, IconName> = {
		pending: 'clock',
		uploading: 'upload',
		done: 'check',
		error: 'alert',
		conflict: 'alert',
		cancelled: 'x'
	};
	const jobWord = (status: UploadStatus) => $_(`files_ws.job_${status}`);
</script>

{#snippet pathRow(item: { path: string; size: number }, sub: string, pick: () => void, channelId: number | null)}
	{@const parts = splitPath(item.path)}
	{@const itself = fileThing(item.path, pick, channelId)}
	<li use:thing={itself}>
		<a
			href={fileLink(item.path, channelId)}
			data-thing-link
			class="files-row files-row--result"
			class:selected={previewPath === item.path}
			aria-current={previewPath === item.path ? 'true' : undefined}
			title={item.path}
			onclick={(event) => openHere(event, pick)}
		>
			<Icon name={fileGlyph(item.path)} size={18} />
			<span class="files-row__name">{parts.name}</span>
			<span class="files-row__meta" data-thing-tail>{formatBytes(item.size)}</span>
			{#if sub}<span class="files-row__sub">{sub}</span>{/if}
		</a>
		<ThingDots thing={itself} over />
	</li>
{/snippet}

<div class="files-host" bind:clientWidth={width}>
	<input
		bind:this={fileInput}
		type="file"
		multiple
		hidden
		tabindex="-1"
		aria-hidden="true"
		onchange={onFileInput}
	/>
	<div class="files-workspace" class:narrow data-files-view={narrow ? (showPreview ? 'preview' : 'list') : 'split'}>
		<LoadLine active={!spacesLoaded || (loading && !files.length) || previewLoading} label={$_('common.loading')} />

		{#if spacesWarning}
			<div class="files-notices">
				<Notice
					tone="warn"
					title={$_('files_ws.spaces_partial')}
					text={$_('files_ws.spaces_partial_text')}
					error={spacesWarning}
					onretry={reloadSpaces}
					retryLabel={$_('files_ws.retry')}
				/>
			</div>
		{/if}

		{#if !spacesLoaded}
			<div class="files-pad">
				<Skeleton variant="row" rows={8} label={$_('files_ws.loading_spaces')} />
			</div>
		{:else if spacesError}
			<div class="files-notices">
				<Notice
					title={$_('files_ws.spaces_failed')}
					text={$_('files_ws.spaces_failed_text')}
					error={spacesError}
					onretry={reloadSpaces}
					retryLabel={$_('files_ws.retry')}
				/>
			</div>
		{:else if selectedChannelId === null}
			<div class="files-pad">
				<EmptyState variant="top" title={$_('files_ws.no_spaces')} text={$_('files_ws.no_spaces_hint')} />
			</div>
		{:else}
			<div class="files-body">
				<section
					class="files-list"
					hidden={narrow && showPreview}
					aria-label={$_('files_ws.list_aria')}
					ondragover={onDragOver}
					ondragleave={onDragLeave}
					ondrop={onDrop}
				>
					<div class="files-tools">
						{#if spaceOptions.length > 1}
							<div class="files-scope">
								<Select
									ariaLabel={$_('files_ws.choose_space')}
									heading={$_('files_ws.choose_space')}
									options={scopeOptions}
									value={scopeValue}
									onchange={onScope}
								/>
							</div>
						{/if}
						<div class="w-field w-field--chrome files-search">
							<Icon name="search" size={16} />
							<input
								type="search"
								bind:value={query}
								placeholder={$_('files_ws.search_space_ph')}
								aria-label={scopeAll ? $_('files_ws.search_all_aria') : $_('files_ws.search_space_aria')}
								autocomplete="off"
								spellcheck="false"
								onkeydown={onSearchKey}
							/>
							{#if query}
								<button type="button" class="w-ibtn w-ibtn--sm files-search__clear" aria-label={$_('files_ws.clear_search')} onclick={clearQuery}>
									<Icon name="x" size={14} />
								</button>
							{/if}
						</div>
					</div>

					{#if scopeAll}
						<div class="files-scroll">
							{#if !searchedThis}
								<div class="files-pad"><EmptyState as="p" title={$_('files_ws.type_query')} /></div>
							{:else if globalSearchLoading}
								<div class="files-pad"><Skeleton variant="row" rows={6} label={$_('files_ws.searching_all')} /></div>
							{:else if globalSearchError}
								<div class="files-notices">
									<Notice
										title={$_('files_ws.search_failed')}
										text={$_('files_ws.search_failed_text')}
										error={globalSearchError}
										onretry={searchAcrossSpaces}
										retryLabel={$_('files_ws.retry')}
									/>
								</div>
							{:else}
								{#if globalSearchWarning}
									<div class="files-notices">
										<Notice
											tone="warn"
											title={$_('files_ws.search_partial')}
											text={$_('files_ws.search_partial_text')}
											error={globalSearchWarning}
											onretry={searchAcrossSpaces}
											retryLabel={$_('files_ws.retry')}
										/>
									</div>
								{/if}
								{#if !globalSearchResults.length}
									<div class="files-pad"><EmptyState as="p" title={$_('files_ws.no_matches', { values: { query: searched } })} /></div>
								{:else}
									<p class="files-count" role="status">{matchesLabel(globalSearchResults.length, globalSearchTotal)}</p>
									<ul class="files-rows" role="list">
										{#each globalSearchResults as result (result.channelId + ':' + result.path)}
											{@render pathRow(
												result,
												[result.channelName, splitPath(result.path).dir].filter(Boolean).join(' · '),
												() => openResult(result),
												result.channelId
											)}
										{/each}
									</ul>
								{/if}
							{/if}
						</div>
					{:else if found}
						<div class="files-scroll">
							{#if found.total === 0}
								<div class="files-pad">
									<EmptyState as="p" title={$_('files_ws.no_matches', { values: { query: query.trim() } })}>
										{#snippet actions()}
											<button type="button" class="w-btn w-btn--sm" onclick={clearQuery}>{$_('files_ws.clear_search')}</button>
										{/snippet}
									</EmptyState>
								</div>
							{:else}
								<p class="files-count" role="status">{matchesLabel(found.items.length, found.total)}</p>
								<ul class="files-rows" role="list">
									{#each found.items as item (item.path)}
										{@render pathRow(item, splitPath(item.path).dir, () => openFile(item.path), selectedChannelId)}
									{/each}
								</ul>
							{/if}
						</div>
					{:else}
						<nav class="files-crumbs" aria-label={$_('files_ws.crumbs_aria')}>
							{#if currentFolder}
								<button
									type="button"
									class="w-ibtn w-ibtn--sm"
									aria-label={$_('files_ws.up_one')}
									title={$_('files_ws.up_one')}
									onclick={() => openFolder(parentFolder(currentFolder))}
								>
									<Icon name="arrowLeft" size={16} />
								</button>
							{/if}
							<ol>
								<li>
									<button
										type="button"
										class="files-crumb"
										aria-current={currentFolder === '' ? 'page' : undefined}
										title={rootName}
										onclick={() => openFolder('')}
									>
										{rootName}
									</button>
								</li>
								{#if trail.gapTarget !== null}
									{@const gapTarget = trail.gapTarget}
									<li>
										<Icon name="chevRight" size={14} />
										<button
											type="button"
											class="files-crumb files-crumb--fold"
											aria-label={$_('files_ws.crumbs_more')}
											title={$_('files_ws.crumbs_more')}
											onclick={() => openFolder(gapTarget)}
										>
											<Icon name="more" size={16} />
										</button>
									</li>
								{/if}
								{#each trail.tail as crumb, index (crumb.path)}
									<li>
										<Icon name="chevRight" size={14} />
										<button
											type="button"
											class="files-crumb"
											aria-current={index === trail.tail.length - 1 ? 'page' : undefined}
											title={crumb.name}
											onclick={() => openFolder(crumb.path)}
										>
											{crumb.name}
										</button>
									</li>
								{/each}
							</ol>
						</nav>

						<div class="files-scroll">
							{#if loadError}
								<div class="files-notices">
									<Notice
										title={$_('files_ws.files_failed')}
										text={$_('files_ws.files_failed_text')}
										error={loadError}
										onretry={reloadFiles}
										retryLabel={$_('files_ws.retry')}
									/>
								</div>
							{:else if loading && !files.length}
								<div class="files-pad"><Skeleton variant="row" rows={9} label={$_('files_ws.loading_files')} /></div>
							{:else if !rows.length}
								<div class="files-pad">
									<EmptyState
										icon="folder"
										as="p"
										title={$_('files_ws.folder_empty_title')}
										text={isMirror
											? $_('files_ws.folder_empty_mirror')
											: narrow
												? $_('files_ws.folder_empty_text_touch')
												: $_('files_ws.folder_empty_text')}
									/>
								</div>
							{:else}
								<ul class="files-rows" role="list">
									{#each rows as node (node.path)}
										{@const itself = node.isFolder ? folderThing(node.path, node.name) : fileThing(node.path, () => openFile(node.path))}
										<li use:thing={itself}>
											{#if node.isFolder}
												<button type="button" class="files-row files-row--folder" onclick={() => openFolder(node.path)}>
													<Icon name="folder" size={18} />
													<span class="files-row__name">{node.name}</span>
													<span class="files-row__meta">{itemsLabel(node.children.length)}</span>
													<Icon name="chevRight" size={14} class="files-row__chev" />
												</button>
											{:else}
												<a
													href={fileLink(node.path)}
													data-thing-link
													class="files-row"
													class:selected={previewPath === node.path}
													aria-current={previewPath === node.path ? 'true' : undefined}
													onclick={(event) => openHere(event, () => openFile(node.path))}
												>
													<Icon name={fileGlyph(node.path)} size={18} />
													<span class="files-row__name">{node.name}</span>
													<span class="files-row__meta" data-thing-tail>{formatBytes(node.file?.size ?? 0)}</span>
												</a>
												<ThingDots thing={itself} over />
											{/if}
										</li>
									{/each}
								</ul>
							{/if}
						</div>
					{/if}

					{#if uploadJobs.length > 0}
						<div class="files-tray" role="status">
							<div class="files-tray__head">
								<span>{uploadSummaryText}</span>
								{#if uploadSummary.done > 0}
									<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => session.dismissCompleted()}>{$_('files_ws.dismiss_done')}</button>
								{/if}
							</div>
							<ul class="files-tray__jobs" aria-label={$_('files_ws.upload_progress')}>
								{#each uploadJobs as job (job.id)}
									<li class="files-job files-job--{job.status}" title={job.dest}>
										<Icon name={JOB_GLYPH[job.status]} size={14} />
										<span class="files-job__name">{job.name}</span>
										<span class="files-job__state">{jobWord(job.status)}</span>
										{#if job.status === 'error' || job.status === 'conflict' || job.status === 'cancelled'}
											<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => void session.retryUpload(job.id)}>{$_('files_ws.retry')}</button>
										{/if}
										{#if job.status !== 'pending' && job.status !== 'uploading'}
											<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('files_ws.dismiss')} onclick={() => session.dismissUpload(job.id)}>
												<Icon name="x" size={14} />
											</button>
										{/if}
									</li>
								{/each}
							</ul>
						</div>
					{/if}

					{#if isDragging && canDrop}
						<div class="files-drop" aria-hidden="true">
							<Icon name="upload" size={28} />
							<span>{currentFolder ? $_('files_ws.drop_to_folder', { values: { folder: currentFolder } }) : $_('files_ws.drop_to_root')}</span>
						</div>
					{/if}
				</section>

				{#if showPreview || !narrow}
					<section class="files-preview" aria-label={$_('files_ws.preview_aria')}>
						{#if previewPath}
							<header class="files-preview__bar">
								{#if narrow}
									<button type="button" class="w-btn w-btn--quiet w-btn--sm files-back" onclick={clearPreview}>
										<Icon name="chevLeft" size={14} />{$_('files_ws.back_to_files')}
									</button>
								{/if}
								<div class="files-preview__title">
									<h3 title={previewPath}>{previewName}</h3>
									{#if previewMeta}<p>{previewMeta}</p>{/if}
								</div>
								<div class="files-preview__actions">
									<button type="button" class="w-btn w-btn--sm" onclick={() => previewPath && downloadFile(previewPath)}>
										<Icon name="download" size={16} />{$_('files_ws.download')}
									</button>
									<ThingDots thing={openedThing(fileThing(previewPath, () => {}))} />
									{#if !narrow}
										<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('files_ws.close_preview')} title={$_('files_ws.close_preview')} onclick={clearPreview}>
											<Icon name="x" size={16} />
										</button>
									{/if}
								</div>
							</header>

							{#if previewLoading}
								<div class="files-preview__body files-pad">
									<Skeleton variant="text" rows={1} label={$_('files_ws.loading_preview')} />
								</div>
							{:else if previewError && !previewUrl && previewText === null}
								<div class="files-preview__body files-notices">
									<Notice
										title={$_('files_ws.preview_failed')}
										text={$_('files_ws.preview_failed_text')}
										error={previewError}
										onretry={() => previewPath && openFile(previewPath)}
										retryLabel={$_('files_ws.retry')}
									/>
								</div>
							{:else if previewKind === 'image' && previewUrl}
								<div class="files-preview__body files-image">
									<img src={previewUrl} alt={previewName} />
								</div>
							{:else if previewKind === 'text'}
								<div class="files-preview__body files-text">
									<LoreFileViewer
										filePath={previewPath}
										fileContent={previewText}
										fileInfo={previewInfo}
										loading={false}
										onClose={clearPreview}
										canEdit={false}
										hostedHeader
									/>
								</div>
							{:else}
								<div class="files-preview__body files-pad">
									<EmptyState icon="file" as="p" title={$_('files_ws.no_inline_preview')} text={$_('files_ws.other_text')} />
								</div>
							{/if}
						{:else}
							<div class="files-pad">
								<EmptyState icon="file" as="p" title={$_('files_ws.preview_empty_title')} text={$_('files_ws.preview_empty_text')} />
							</div>
						{/if}
					</section>
				{/if}
			</div>
		{/if}
	</div>
</div>

<style>
	.files-host {
		height: 100%;
		min-height: 0;
		width: 100%;
		min-width: 0;
	}
	.files-workspace {
		position: relative;
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		overflow: hidden;
		background: var(--w-bg);
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	/* Zero-weight reset, so every class below keeps its own margins. */
	.files-workspace :where(h3, p, ul, ol) {
		margin: 0;
		padding: 0;
	}

	/* ---------- notices and states: where the action was ---------- */
	.files-notices {
		flex: none;
		padding: 12px var(--w-gutter) 0;
	}
	.files-pad {
		padding: 16px var(--w-gutter);
	}
	.files-notices :global(.w-notice) {
		margin: 0;
	}

	/* ---------- the two columns, divided by one hairline ---------- */
	.files-body {
		display: flex;
		flex: 1;
		min-height: 0;
		min-width: 0;
	}
	.files-list {
		position: relative;
		display: flex;
		flex: 0 0 clamp(320px, 34%, 440px);
		flex-direction: column;
		min-width: 0;
		min-height: 0;
		border-right: var(--w-bw) solid var(--w-line);
	}
	.files-list[hidden] {
		display: none;
	}
	.narrow .files-list {
		flex: 1 1 auto;
		border-right: 0;
	}
	.files-preview {
		display: flex;
		flex: 1;
		flex-direction: column;
		min-width: 0;
		min-height: 0;
	}

	/* ---------- list tools: scope + search, then the breadcrumb ---------- */
	.files-tools {
		display: flex;
		flex: none;
		align-items: center;
		gap: 8px;
		box-sizing: border-box;
		padding: 10px 12px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.files-scope {
		flex: 0 1 150px;
		min-width: 96px;
	}
	.files-scope :global(.w-select) {
		width: 100%;
		justify-content: space-between;
	}
	/* A zero basis: the field's own 100% width would otherwise outweigh the scope picker's 150px
	   and squeeze the space name down to "Wabi…". */
	.files-search {
		flex: 1 1 0;
		width: auto;
		min-width: 0;
	}
	.files-search input::-webkit-search-cancel-button {
		display: none;
	}
	.files-search__clear {
		margin-right: -6px;
	}

	.files-crumbs {
		display: flex;
		flex: none;
		align-items: center;
		gap: 4px;
		box-sizing: border-box;
		min-height: 40px;
		padding: 0 8px 0 12px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.files-crumbs ol {
		display: flex;
		flex: 1;
		align-items: center;
		min-width: 0;
		overflow: hidden;
		list-style: none;
	}
	.files-crumbs li {
		display: flex;
		flex: 0 1 auto;
		align-items: center;
		gap: 2px;
		min-width: 0;
	}
	.files-crumbs li :global(svg) {
		color: var(--w-faint);
	}
	.files-crumb {
		display: inline-flex;
		align-items: center;
		box-sizing: border-box;
		min-width: 0;
		max-width: 180px;
		height: 28px;
		margin: 0;
		padding: 0 6px;
		overflow: hidden;
		border: 0;
		border-radius: var(--radius-inner);
		background: transparent;
		color: var(--w-mute);
		font: var(--w-t-label);
		text-overflow: ellipsis;
		white-space: nowrap;
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease), color var(--w-dur-1) var(--w-ease);
	}
	.files-crumb:hover {
		background: color-mix(in srgb, var(--w-raise) 70%, transparent);
		color: var(--w-text);
	}
	.files-crumb[aria-current='page'] {
		color: var(--w-text);
	}
	.files-crumb:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}

	/* ---------- rows (§7.11): hairline-free lists, selection grammar §5.2 ---------- */
	.files-scroll {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.files-count {
		padding: 10px 16px 4px;
		color: var(--w-faint);
		font: var(--w-t-micro);
		font-variant-numeric: tabular-nums;
	}
	.files-rows {
		padding: 6px 8px 12px;
		list-style: none;
	}
	.files-row {
		display: grid;
		grid-template-columns: 18px minmax(0, 1fr) auto auto;
		grid-template-areas: 'glyph name meta chev';
		align-items: center;
		column-gap: 10px;
		box-sizing: border-box;
		width: 100%;
		min-height: 40px;
		margin: 0;
		padding: 0 10px 0 12px;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-align: left;
		text-decoration: none;
		cursor: pointer;
		transition: background-color var(--w-dur-1) var(--w-ease);
	}
	.files-row > :global(svg:first-child) {
		grid-area: glyph;
		color: var(--w-faint);
	}
	.files-row--folder > :global(svg:first-child) {
		color: var(--w-mute);
	}
	.files-row :global(.files-row__chev) {
		grid-area: chev;
		margin-left: -4px;
		color: var(--w-faint);
	}
	.files-row:hover {
		background: color-mix(in srgb, var(--w-raise) 70%, transparent);
	}
	.files-row.selected {
		background: var(--w-raise);
	}
	.files-row.selected > :global(svg:first-child) {
		color: var(--w-sig);
	}
	.files-row.selected .files-row__name {
		font-weight: 500;
	}
	.files-row:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	:global(:root[data-char='contrast']) .files-row:hover {
		background: transparent;
		box-shadow: inset 0 0 0 1px var(--w-line-strong);
	}
	:global(:root[data-char='contrast']) .files-row.selected {
		background: var(--w-raise);
		box-shadow: inset 0 0 0 1px var(--w-line-strong);
	}
	.files-row__name {
		grid-area: name;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.files-row__meta {
		grid-area: meta;
		color: var(--w-faint);
		font: var(--w-t-micro);
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	/* A result names its folder (and, across spaces, its space) on a second line. */
	.files-row--result {
		grid-template-areas: 'glyph name meta' '. sub sub';
		grid-template-columns: 18px minmax(0, 1fr) auto;
		align-items: baseline;
		row-gap: 1px;
		padding-top: 7px;
		padding-bottom: 8px;
	}
	.files-row--result > :global(svg:first-child) {
		align-self: center;
	}
	.files-row__sub {
		grid-area: sub;
		min-width: 0;
		overflow: hidden;
		color: var(--w-faint);
		font: var(--w-t-micro);
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	/* ---------- upload tray ---------- */
	.files-tray {
		flex: none;
		border-top: var(--w-bw) solid var(--w-line);
		background: var(--w-bg);
	}
	.files-tray__head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 6px 8px 2px 16px;
		color: var(--w-mute);
		font: var(--w-t-micro);
	}
	.files-tray__jobs {
		max-height: 148px;
		padding: 2px 8px 8px;
		overflow-y: auto;
		list-style: none;
	}
	.files-job {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 32px;
		padding: 0 4px 0 8px;
		font: var(--w-t-small);
	}
	.files-job > :global(svg:first-child) {
		color: var(--w-faint);
	}
	.files-job--uploading > :global(svg:first-child) {
		color: var(--w-accent);
	}
	.files-job--done > :global(svg:first-child) {
		color: var(--w-ok);
	}
	.files-job--error > :global(svg:first-child),
	.files-job--conflict > :global(svg:first-child) {
		color: var(--w-danger);
	}
	.files-job__name {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.files-job__state {
		color: var(--w-faint);
		font: var(--w-t-micro);
		white-space: nowrap;
	}

	/* ---------- drop target: an accent edge says "this is where it lands" ---------- */
	.files-drop {
		position: absolute;
		inset: 0;
		z-index: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 10px;
		background: color-mix(in srgb, var(--w-bg) 90%, transparent);
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
		color: var(--w-text);
		font: var(--w-t-label);
		text-align: center;
		pointer-events: none;
	}

	/* ---------- the preview page ---------- */
	.files-preview__bar {
		display: flex;
		flex: none;
		align-items: center;
		gap: 8px;
		box-sizing: border-box;
		min-height: 56px;
		padding: 8px 12px 8px 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.narrow .files-preview__bar {
		padding-left: 8px;
	}
	.files-back {
		flex: none;
	}
	.files-preview__title {
		flex: 1;
		min-width: 0;
	}
	.files-preview__title h3 {
		overflow: hidden;
		font: var(--w-t-label);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.files-preview__title p {
		overflow: hidden;
		color: var(--w-faint);
		font: var(--w-t-micro);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.files-preview__actions {
		display: flex;
		flex: none;
		align-items: center;
		gap: 4px;
	}
	.files-preview__body {
		flex: 1;
		min-height: 0;
		overflow: auto;
	}
	.files-image {
		display: grid;
		place-items: center;
		padding: 16px;
		background: var(--w-sink);
	}
	.files-image img {
		max-width: 100%;
		max-height: 100%;
		object-fit: contain;
	}
	.files-text {
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}

	/* ---------- phones and touch: 44px targets; one level per screen ---------- */
	.narrow .files-row,
	.narrow .files-crumbs {
		min-height: 48px;
	}
	.narrow .files-crumb {
		height: 36px;
	}
	@media (pointer: coarse) {
		.files-row,
		.narrow .files-row {
			min-height: 52px;
		}
		.files-crumbs,
		.narrow .files-crumbs {
			min-height: 48px;
		}
		.files-crumb,
		.narrow .files-crumb {
			height: 40px;
		}
		.files-job {
			min-height: 44px;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.files-row,
		.files-crumb {
			transition: none;
		}
	}
</style>
