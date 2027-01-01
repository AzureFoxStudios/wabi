<script lang="ts">
	import { thing } from '$lib/context-menu/thing';
	import { _ } from '$lib/i18n';
	import { confirmAction } from '$lib/confirm';
	import { openWorkspace } from '$lib/workspaces/bridge';
	import { onDestroy, onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { notebookOwner } from '$lib/notes/scope';
	import { LocalNotebook } from '$lib/notes/db';
	import { parseReaderNoteSource } from '$lib/notes/readerBridge';
	import { openNotesSurface } from '$lib/notesWorkspace';
	import ReaderIcon from './ReaderIcon.svelte';
	import ReaderTabImpl from './ReaderTabImpl.svelte';
	import {
		openReaderStableDocument,
		readerSelection,
		updateReaderSelectionDocument,
		type ReaderDocumentSelection,
		type ReaderKept
	} from '$lib/readerWorkspace';
	import { keptNow } from '$lib/readerKept';
	import { refreshE2eeStatus } from '$lib/dm/dmE2eeState';
	import { channels } from '$lib/channelStore';
	import {
		acceptReaderSuggestion,
		addReaderDocumentComment,
		discardReaderDocument,
		documentKept,
		ensureReaderDocument,
		findReaderDocumentForSelection,
		flushReaderDocument,
		hydrateReaderDocuments,
		learnReaderDocumentOrigin,
		promoteReaderDocument,
		readerDocuments,
		readerDocumentsHydrated,
		readerDocumentSaveState,
		readerDocumentScope,
		readerStoragePersistent,
		readerStorageError,
		readerRecoveryAvailable,
		exportReaderRecoverySources,
		retryReaderDocumentStorage,
		rejectReaderSuggestion,
		removeReaderDocumentComment,
		setReaderDocumentCommentResolved,
		updateReaderDocument,
		updateReaderSuggestion,
		type ReaderLocalDocument,
		type ReaderWorkMode
	} from '$lib/readerDocuments';

	let mode: ReaderWorkMode = 'read';
	let activeDocumentId: string | null = null;
	let editorTitle = '';
	let editorText = '';
	let activeSuggestionId: string | null = null;
	let commentDraft = '';
	let documentsOpen = false;
	/** A post is for reading first: the pencil brings the bar. A draft of it on this device shows the bar by itself. */
	let toolsOpen = false;
	let remoteNotice = '';
	let online = typeof navigator === 'undefined' ? true : navigator.onLine;
	let lastSelectionIdentity = '';
	let showingLocalDraft = false;

	$: selection = $readerSelection;
	$: documentMap = $readerDocuments;
	$: activeDocument = activeDocumentId ? documentMap[activeDocumentId] || null : null;
	$: localDocuments = Object.values(documentMap).sort((a, b) => b.updatedAt - a.updatedAt);
	$: saveState = activeDocumentId ? ($readerDocumentSaveState[activeDocumentId] || 'idle') : 'idle';
	$: openSuggestionCount = activeDocument?.suggestions.filter((suggestion) => suggestion.status === 'open').length || 0;
	$: unresolvedCommentCount = activeDocument?.comments.filter((comment) => !comment.resolved).length || 0;
	$: canWork = Boolean(selection && selection.contentType !== 'images');
	$: showBar = !selection?.post || toolsOpen || Boolean(activeDocument);
	$: sourceNote = parseReaderNoteSource(selection?.sourceDocKey || activeDocument?.sourceDocKey);
	$: canReturnToNote = sourceNote && sourceNote.scopeId === $notebookOwner.owner?.scopeId;
	$: selectionIdentity = selection
		? `${selection.id}|${selection.documentId || selection.docKey}`
		: '';

	$: if (selectionIdentity !== lastSelectionIdentity) {
		lastSelectionIdentity = selectionIdentity;
		mode = 'read';
		activeSuggestionId = null;
		commentDraft = '';
		documentsOpen = false;
		toolsOpen = false;
		remoteNotice = '';
		showingLocalDraft = selection?.source === 'document';
		activeDocumentId = selection?.documentId || null;
	}

	$: if (selection && $readerDocumentsHydrated) {
		// Reference the store reactively, then use the common lookup helper.
		documentMap;
		const existing = findReaderDocumentForSelection(selection);
		if (existing && activeDocumentId !== existing.documentId) activeDocumentId = existing.documentId;
		if (existing) learnReaderDocumentOrigin(existing, selection);
		if (selection.source === 'document' && existing && mode === 'read' &&
			(selection.content !== existing.content || selection.title !== existing.title)) {
			updateReaderSelectionDocument({ title: existing.title, content: existing.content });
			showingLocalDraft = true;
		}
	}

	onMount(() => {
		void hydrateReaderDocuments();
		const updateOnline = () => { online = navigator.onLine; };
		window.addEventListener('online', updateOnline);
		window.addEventListener('offline', updateOnline);
		return () => {
			window.removeEventListener('online', updateOnline);
			window.removeEventListener('offline', updateOnline);
		};
	});

	onDestroy(() => {
		if (activeDocumentId) void flushReaderDocument(activeDocumentId);
	});

	function saveLabel(activeDocument: ReaderLocalDocument | null, saveState: string, online: boolean): string {
		if (!activeDocument) return $_('reader_doc.read_only');
		if (saveState === 'dirty' || saveState === 'saving') return $_('reader_doc.saving_locally');
		if (saveState === 'error') return $_('reader_doc.local_save_attention');
		const base = saveState === 'saved' ? $_('reader_doc.saved_locally') : $_('locality.local_draft');
		return online ? base : $_('reader_doc.with_offline', { values: { base } });
	}

	function kindLabel(document: ReaderLocalDocument): string {
		return document.kind === 'native' ? $_('reader_doc.wabi_document') : $_('locality.local_draft');
	}

	function syncPreview(title: string, content: string): void {
		updateReaderSelectionDocument({ title, content });
	}

	async function documentForCurrentSelection(): Promise<ReaderLocalDocument | null> {
		if (!selection || selection.contentType === 'images') return null;
		const current = selection;
		const document = await ensureReaderDocument(current);
		if (get(readerSelection)?.id !== current.id) return null;
		activeDocumentId = document.documentId;
		return document;
	}

	async function enterMode(nextMode: ReaderWorkMode): Promise<void> {
		if (nextMode === 'read') {
			const current = selection?.id;
			if (activeDocumentId) await flushReaderDocument(activeDocumentId);
			if (get(readerSelection)?.id !== current) return;
			const document = activeDocumentId ? documentMap[activeDocumentId] : null;
			if (document && showingLocalDraft) syncPreview(document.title, document.content);
			mode = 'read';
			activeSuggestionId = null;
			return;
		}
		if (!canWork) return;
		const document = await documentForCurrentSelection();
		if (!document) return;
		showingLocalDraft = true;
		if (nextMode === 'suggest') {
			const openSuggestion = [...document.suggestions].reverse().find((suggestion) => suggestion.status === 'open');
			activeSuggestionId = openSuggestion?.id || null;
			editorTitle = openSuggestion?.title || document.title;
			editorText = openSuggestion?.content || document.content;
			syncPreview(editorTitle, editorText);
		} else {
			activeSuggestionId = null;
			editorTitle = document.title;
			editorText = document.content;
			syncPreview(document.title, document.content);
		}
		mode = nextMode;
	}

	function handleEditorChange(): void {
		if (!activeDocumentId) return;
		if (mode === 'edit') {
			const next = updateReaderDocument(activeDocumentId, { title: editorTitle, content: editorText });
			if (next) syncPreview(next.title, next.content);
			return;
		}
		if (mode === 'suggest') {
			const suggestion = updateReaderSuggestion(activeDocumentId, activeSuggestionId, {
				title: editorTitle,
				content: editorText
			});
			if (suggestion) {
				activeSuggestionId = suggestion.id;
				syncPreview(suggestion.title, suggestion.content);
			}
		}
	}

	function applySuggestion(suggestionId: string): void {
		if (!activeDocumentId) return;
		const next = acceptReaderSuggestion(activeDocumentId, suggestionId);
		if (!next) return;
		activeSuggestionId = null;
		showingLocalDraft = true;
		syncPreview(next.title, next.content);
		mode = 'read';
	}

	function discardSuggestion(suggestionId: string): void {
		if (!activeDocumentId) return;
		const next = rejectReaderSuggestion(activeDocumentId, suggestionId);
		if (!next) return;
		if (activeSuggestionId === suggestionId) activeSuggestionId = null;
		syncPreview(next.title, next.content);
		mode = 'read';
	}

	function addComment(): void {
		if (!activeDocumentId || !commentDraft.trim()) return;
		addReaderDocumentComment(activeDocumentId, commentDraft);
		commentDraft = '';
	}

	async function promoteCurrentDocument(): Promise<void> {
		if (!activeDocumentId) return;
		const current = selection?.id;
		const promoted = promoteReaderDocument(activeDocumentId);
		if (!promoted) return;
		await flushReaderDocument(promoted.documentId);
		if (get(readerSelection)?.id !== current) return;
		openLocalDocument(promoted);
	}

	async function discardCurrentWorkingCopy(): Promise<void> {
		if (!activeDocument || activeDocument.kind !== 'working-copy') return;
		const current = selection?.id;
		const title = activeDocument.originalTitle;
		const content = activeDocument.originalContent;
		const id = activeDocument.documentId;
		if (!(await confirmAction({ title: $_('rdw.discard_title'), body: $_('rdw.discard_body'), confirm: $_('common.discard'), danger: true }))) return;
		await discardReaderDocument(id);
		if (get(readerSelection)?.id !== current || get(readerDocuments)[id]) return;
		activeDocumentId = null;
		mode = 'read';
		showingLocalDraft = false;
		activeSuggestionId = null;
		syncPreview(title, content);
	}

	function viewSourceSnapshot(): void {
		if (!activeDocument || activeDocument.kind !== 'working-copy') return;
		showingLocalDraft = false;
		mode = 'read';
		syncPreview(activeDocument.originalTitle, activeDocument.originalContent);
	}

	function resumeLocalDraft(): void {
		if (!activeDocument) return;
		showingLocalDraft = true;
		syncPreview(activeDocument.title, activeDocument.content);
	}

	function openLocalDocument(document: ReaderLocalDocument): void {
		activeDocumentId = document.documentId;
		showingLocalDraft = true;
		mode = 'read';
		activeSuggestionId = null;
		documentsOpen = false;
		openReaderStableDocument({
			documentId: document.documentId,
			title: document.title,
			content: document.content,
			format: document.format,
			language: document.language,
			sourceDocKey: document.sourceDocKey,
			kept: documentKept(document)
		});
	}

	/**
	 * Share, Collaborate and Make presentation each make a copy that no longer knows where it came from, and that copy
	 * can be shared. So what came out of an encrypted chat stops here, and is told why.
	 */
	async function staysHere(origin: ReaderKept | null, over: () => boolean): Promise<boolean> {
		const rooms = get(channels);
		let kept = keptNow(origin, rooms);
		remoteNotice = '';
		if (!kept || !origin) return false;
		if (!origin.roomId) { remoteNotice = $_('reader_doc.kept_unknown'); return true; }
		if (kept !== 'encrypted-message' && kept !== 'experimental-encryption') {
			// This reason can be over, and nobody else asks while the chat itself is closed.
			if (!rooms.some((room) => room.id === origin.roomId)) { remoteNotice = $_('reader_doc.kept_room_gone'); return true; }
			remoteNotice = $_(kept === 'encryption-pending' ? 'reader_doc.kept_encryption_pending' : 'reader_doc.kept_checking');
			await refreshE2eeStatus(origin.roomId).catch(() => {});
			if (over()) return true;
			kept = keptNow(origin, get(channels));
			remoteNotice = '';
			if (!kept) return false;
			if (kept === 'checking') kept = 'status-unavailable';
		}
		remoteNotice = $_(`reader_doc.kept_${kept.replaceAll('-', '_')}`);
		return true;
	}

	/** Only the last press counts, and only while its document is still open here: an answer can take long on a weak line. */
	let presses = 0;
	let closed = false;
	onDestroy(() => { closed = true; });

	async function prepareWorkspaceSource() {
        if (!activeDocumentId || !selection) return null;
        const id = activeDocumentId, selected = selection.id, scope = get(readerDocumentScope), press = ++presses;
        const over = () => closed || press !== presses || get(readerDocumentScope) !== scope || get(readerSelection)?.id !== selected || !get(readerDocuments)[id];
        if (over() || await staysHere(documentKept(get(readerDocuments)[id]), over)) return null;
        await flushReaderDocument(id);
        if (over()) return null;
        if (get(readerDocumentSaveState)[id] === 'error') { remoteNotice = $_('reader_doc.local_save_failed'); return null; }
        const document = get(readerDocuments)[id];
        return { title: document.title, content: document.content, format: document.format, sourceKey: `reader:${document.documentId}:revision:${document.revision}` };
    }
    async function explainRemoteState(action: 'share' | 'live'): Promise<void> {
        try {
            const source = await prepareWorkspaceSource();
            if (source) openWorkspace('documents', { source, shareMode: action === 'live' ? 'live' : 'snapshot' });
        } catch (error) { remoteNotice = error instanceof Error ? error.message : $_('reader_doc.could_open_sharing'); }
    }
    async function makePresentationFromReader(): Promise<void> {
        try { const source = await prepareWorkspaceSource(); if (source) openWorkspace('present', { source }); }
        catch (error) { remoteNotice = error instanceof Error ? error.message : $_('reader_doc.could_prepare_presentation'); }
    }

	function formatUpdated(timestamp: number): string {
		const age = Math.max(0, Date.now() - timestamp);
		if (age < 60_000) return $_('reader_doc.just_now');
		if (age < 3_600_000) return $_('reader_doc.minutes_ago', { values: { n: Math.floor(age / 60_000) } });
		if (age < 86_400_000) return $_('reader_doc.hours_ago', { values: { n: Math.floor(age / 3_600_000) } });
		return new Date(timestamp).toLocaleDateString();
	}
	async function returnToNote(): Promise<void> {
		const target = sourceNote, owner = $notebookOwner.owner, current = selection?.id;
		if (!target || !owner || owner.scopeId !== target.scopeId) return;
		if (activeDocumentId) {
			const id = activeDocumentId;
			await flushReaderDocument(id);
			if (get(readerDocumentSaveState)[id] === 'error') { remoteNotice = $_('reader_doc.unsaved_return'); return; }
		}
		if (get(readerSelection)?.id !== current || !owner.isCurrent()) return;
		try {
			const note = await new LocalNotebook(owner).get(target.noteId);
			if (get(readerSelection)?.id !== current || !owner.isCurrent()) return;
			if (!note) { remoteNotice = $_('reader_doc.original_deleted'); return; }
			openNotesSurface(target);
		} catch (error) { remoteNotice = error instanceof Error ? error.message : $_('reader_doc.could_reopen'); }
	}
	async function downloadRecovery(): Promise<void> {
		const scope = get(readerDocumentScope), identity = get(notebookOwner);
		try {
			const raw = await exportReaderRecoverySources();
			if (get(readerDocumentScope) !== scope || get(notebookOwner) !== identity) return;
			const url = URL.createObjectURL(new Blob([raw], { type: 'application/json' }));
			const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'wabi-reader-recovery.json'; anchor.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (error) { remoteNotice = error instanceof Error ? error.message : $_('reader_doc.could_export'); }
	}
</script>

<div class="reader-workbench" class:has-selection={Boolean(selection)}>
	{#if showBar}
	<div class="reader-document-bar" class:reader-document-bar--home={!selection}>
		<div class="reader-document-identity">
			{#if activeDocument}
				<span class="reader-document-kind">{kindLabel(activeDocument)}</span>
				<span class="reader-document-privacy">{$_('locality.private_device')}</span>
			{:else if selection}
				<span class="reader-document-kind">{$_('places.reader')}</span>
				<span class="reader-document-privacy">{$_('reader_doc.source_unchanged')}</span>
			{:else}
				<span class="reader-document-privacy">{$_('locality.private_device')}</span>
			{/if}
		</div>

		{#if selection && canWork}
			<div class="w-seg reader-work-modes" role="group" aria-label={$_('reader_doc.document_mode')}>
				<button type="button" aria-pressed={mode === 'read'} on:click={() => enterMode('read')}>{$_('office.editor.read')}</button>
				<button type="button" aria-pressed={mode === 'edit'} on:click={() => enterMode('edit')}>{$_('office.editor.edit')}</button>
				<button type="button" aria-pressed={mode === 'suggest'} on:click={() => enterMode('suggest')}>
					{$_('reader_doc.suggest')}{openSuggestionCount ? ` ${openSuggestionCount}` : ''}
				</button>
				<button type="button" aria-pressed={mode === 'comment'} on:click={() => enterMode('comment')}>
					{$_('office.editor.comment')}{unresolvedCommentCount ? ` ${unresolvedCommentCount}` : ''}
				</button>
			</div>
		{/if}

		<div class="reader-document-actions">
			{#if canReturnToNote}<button type="button" class="w-btn w-btn--sm reader-action-emphasis" on:click={returnToNote}>{$_('reader_doc.return_to_note')}</button>{/if}
			{#if activeDocument}
				<span class="reader-local-save" class:error={saveState === 'error'}>{saveLabel(activeDocument, saveState, online)}</span>
				{#if activeDocument.kind === 'working-copy'}
					<button type="button" class="w-btn w-btn--sm reader-action-emphasis" on:click={promoteCurrentDocument}>{$_('reader_doc.save_as_wabi')}</button>
					{#if showingLocalDraft}
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={viewSourceSnapshot}>{$_('reader_doc.view_source')}</button>
					{:else}
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={resumeLocalDraft}>{$_('reader_doc.resume_local')}</button>
					{/if}
					<button type="button" class="w-btn w-btn--quiet w-btn--sm reader-action-danger" on:click={discardCurrentWorkingCopy}>{$_('reader_doc.discard_draft')}</button>
				{/if}
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => explainRemoteState('share')}>{$_('office.share.share')}</button>
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => explainRemoteState('live')}>{$_('reader_doc.collaborate')}</button>
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={makePresentationFromReader}>{$_('reader_doc.make_presentation')}</button>
			{/if}
			<div class="reader-documents-menu-wrap">
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-expanded={documentsOpen} on:click={() => (documentsOpen = !documentsOpen)}>
					{$_('places.documents')}{localDocuments.length ? ` ${localDocuments.length}` : ''}
				</button>
				{#if documentsOpen}
					<div class="reader-documents-menu">
						<div class="reader-documents-menu-head">
							<strong>{$_('reader_doc.local_documents')}</strong>
							<span>{$_('reader_doc.count_on_device', { values: { count: localDocuments.length } })}</span>
						</div>
						{#if localDocuments.length === 0}
							<p>{$_('reader_doc.first_change_hint')}</p>
						{:else}
							{#each localDocuments as document (document.documentId)}
								<button type="button" class="reader-document-row" use:thing={{ kind: 'document', title: document.title, actions: () => ({ open: () => openLocalDocument(document), copyText: document.content || null }) }} on:click={() => openLocalDocument(document)}>
									<span class="reader-document-row-main">
										<strong>{document.title}</strong>
										<small>{kindLabel(document)} · {document.format}</small>
									</span>
									<span class="reader-document-row-time">{formatUpdated(document.updatedAt)}</span>
								</button>
							{/each}
						{/if}
					</div>
				{/if}
			</div>
		</div>
	</div>
	{/if}
	{#if $readerStorageError}
		<div class="reader-storage-notice" role="alert"><span>{$readerStorageError}</span><button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => retryReaderDocumentStorage()}>{$_('reader_doc.retry_storage')}</button><button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={downloadRecovery}>{$_('reader_doc.download_recovery')}</button></div>
	{/if}
	{#if $readerRecoveryAvailable.legacyDocuments || $readerRecoveryAvailable.localSources}
		<div class="reader-storage-notice"><span>{$_('reader_doc.older_writing_notice')}</span><button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={downloadRecovery}>{$_('reader_doc.download_older')}</button></div>
	{/if}

	{#if remoteNotice}
		<div class="reader-remote-notice" role="status">
			<span>{remoteNotice}</span>
			<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('common.dismiss')} on:click={() => (remoteNotice = '')}><ReaderIcon name="close" size={14} /></button>
		</div>
	{/if}

	<div class="reader-workbench-body" class:editing={mode === 'edit' || mode === 'suggest'} class:commenting={mode === 'comment'}>
		{#if (mode === 'edit' || mode === 'suggest') && activeDocument}
			<section class="reader-editor-pane" aria-label={mode === 'suggest' ? $_('reader_doc.suggestion_editor') : $_('reader_doc.document_editor')}>
				<div class="reader-editor-head">
					<div>
						<strong>{mode === 'suggest' ? $_('reader_doc.suggestion_label') : $_('reader_doc.local_editor')}</strong>
						<small>{mode === 'suggest' ? $_('reader_doc.canonical_note') : $_('reader_doc.persisted_note')}</small>
					</div>
					<span>{activeDocument.format}{activeDocument.language ? ` · ${activeDocument.language}` : ''}</span>
				</div>
				<label class="reader-editor-title">
					<span>{$_('reader_doc.title_label')}</span>
					<input class="w-field" bind:value={editorTitle} on:input={handleEditorChange} />
				</label>
				<textarea
					class:code-editor={activeDocument.format === 'code'}
					bind:value={editorText}
					on:input={handleEditorChange}
					spellcheck={activeDocument.format !== 'code'}
					aria-label={$_('reader_doc.document_content')}
				></textarea>
				<div class="reader-editor-foot">
					<span>{editorText.length.toLocaleString()} {$_('reader_doc.characters')} · {saveLabel(activeDocument, saveState, online)}</span>
					{#if mode === 'suggest' && activeSuggestionId}
						<div class="reader-suggestion-actions">
							<button type="button" class="w-btn w-btn--sm reader-action-emphasis" on:click={() => applySuggestion(activeSuggestionId!)}>{$_('reader_doc.apply_suggestion')}</button>
							<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => discardSuggestion(activeSuggestionId!)}>{$_('reader_doc.reject')}</button>
						</div>
					{/if}
				</div>
				{#if mode === 'suggest' && openSuggestionCount > 0}
					<div class="reader-open-suggestions">
						<strong>{$_('reader_doc.open_suggestions')}</strong>
						{#each activeDocument.suggestions.filter((suggestion) => suggestion.status === 'open') as suggestion (suggestion.id)}
							<div class="reader-suggestion-row" class:active={suggestion.id === activeSuggestionId}>
								<button type="button" class="reader-suggestion-copy" on:click={() => {
									activeSuggestionId = suggestion.id;
									editorTitle = suggestion.title;
									editorText = suggestion.content;
									syncPreview(suggestion.title, suggestion.content);
								}}>
									<span>{$_('reader_doc.revision_n', { values: { n: suggestion.baseRevision + 1 } })}</span>
									<small>{formatUpdated(suggestion.updatedAt)}</small>
								</button>
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => applySuggestion(suggestion.id)}>{$_('reader_doc.apply')}</button>
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => discardSuggestion(suggestion.id)}>{$_('reader_doc.reject')}</button>
							</div>
						{/each}
					</div>
				{/if}
			</section>
		{/if}

		<div class="reader-workbench-reader">
			<ReaderTabImpl onedit={showBar ? undefined : () => (toolsOpen = true)} />
		</div>

		{#if mode === 'comment' && activeDocument}
			<aside class="reader-comments-pane" aria-label={$_('reader_doc.document_comments')}>
				<div class="reader-comments-head">
					<div>
						<strong>{$_('reader_doc.comments_heading')}</strong>
						<small>{$_('reader_doc.comments_stored')}</small>
					</div>
					<span>{$_('reader_doc.open_count', { values: { count: unresolvedCommentCount } })}</span>
				</div>
				<div class="reader-comment-compose">
					<textarea class="w-field" bind:value={commentDraft} placeholder={$_('reader_doc.add_comment_placeholder')}></textarea>
					<button type="button" class="w-btn w-btn--sm reader-action-emphasis" disabled={!commentDraft.trim()} on:click={addComment}>{$_('reader_doc.add_comment')}</button>
				</div>
				<div class="reader-comments-list">
					{#if activeDocument.comments.length === 0}
						<p>{$_('reader_doc.no_comments')}</p>
					{:else}
						{#each [...activeDocument.comments].reverse() as comment (comment.id)}
							<article class:resolved={comment.resolved}>
								<div class="reader-comment-meta">
									<span>{comment.resolved ? $_('reader_doc.resolved') : $_('common.open')} · {formatUpdated(comment.updatedAt)}</span>
									<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('common.delete')} on:click={() => removeReaderDocumentComment(activeDocument.documentId, comment.id)}><ReaderIcon name="close" size={14} /></button>
								</div>
								<p>{comment.body}</p>
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => setReaderDocumentCommentResolved(activeDocument.documentId, comment.id, !comment.resolved)}>
									{comment.resolved ? $_('reader_doc.reopen') : $_('reader_doc.resolve')}
								</button>
							</article>
						{/each}
					{/if}
				</div>
			</aside>
		{/if}
	</div>

	{#if activeDocument && $readerStoragePersistent === false}
		<div class="reader-storage-caveat">{$_('reader_doc.storage_caveat')}</div>
	{/if}
</div>

<style>
	.reader-workbench {
		position: relative;
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		container: reader-workbench / inline-size;
		background: var(--w-bg);
		color: var(--w-text);
		font: var(--w-t-ui);
	}

	/* ---------- document bar ---------- */
	.reader-document-bar {
		z-index: 20;
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 44px;
		padding: 6px 12px 6px 20px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.reader-document-identity {
		display: flex;
		align-items: baseline;
		gap: 10px;
		min-width: 0;
		white-space: nowrap;
	}
	.reader-document-kind {
		font: var(--w-t-label);
	}
	.reader-document-privacy,
	.reader-local-save {
		color: var(--w-faint);
		font: var(--w-t-small);
		white-space: nowrap;
	}
	.reader-local-save.error {
		color: var(--w-danger);
	}
	.reader-document-actions {
		display: flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		margin-inline-start: auto;
	}
	.reader-local-save {
		margin-inline-end: 4px;
	}
	.reader-action-danger {
		color: var(--w-danger);
	}

	/* ---------- documents menu ---------- */
	.reader-documents-menu-wrap {
		position: relative;
	}
	.reader-documents-menu {
		position: absolute;
		inset-inline-end: 0;
		top: calc(100% + 6px);
		z-index: 60;
		width: min(360px, calc(100vw - 24px));
		max-height: 430px;
		overflow: auto;
		padding: 6px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-lift);
		box-shadow: var(--w-shadow);
	}
	.reader-documents-menu-head {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 12px;
		padding: 6px 8px;
	}
	.reader-documents-menu-head strong {
		font: var(--w-t-label);
	}
	.reader-documents-menu-head span,
	.reader-documents-menu p {
		color: var(--w-faint);
		font: var(--w-t-small);
	}
	.reader-documents-menu p {
		margin: 0;
		padding: 4px 8px 8px;
	}
	.reader-document-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		width: 100%;
		padding: 8px;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--w-text);
		text-align: start;
		cursor: pointer;
	}
	.reader-document-row:hover {
		background: var(--w-raise);
	}
	.reader-document-row-main {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.reader-document-row-main strong {
		overflow: hidden;
		font: var(--w-t-label);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.reader-document-row-main small,
	.reader-document-row-time {
		flex-shrink: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}

	/* ---------- notices ---------- */
	.reader-storage-notice,
	.reader-remote-notice,
	.reader-storage-caveat {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		padding: 8px 12px 8px 20px;
		border-bottom: var(--w-bw) solid var(--w-line);
		background: var(--w-bg2);
		color: var(--w-text);
		font: var(--w-t-small);
	}
	.reader-storage-notice span,
	.reader-remote-notice span {
		flex: 1 1 240px;
	}
	.reader-storage-caveat {
		border-top: var(--w-bw) solid var(--w-line);
		border-bottom: 0;
		background: color-mix(in srgb, var(--w-warn) 10%, var(--w-bg));
	}

	/* ---------- body: editor | page | comments ---------- */
	.reader-workbench-body {
		position: relative;
		display: flex;
		flex: 1;
		min-height: 0;
		overflow: hidden;
	}
	.reader-workbench-reader {
		flex: 1 1 auto;
		min-width: 0;
		min-height: 0;
	}
	.reader-editor-pane {
		display: flex;
		flex: 0 1 46%;
		flex-direction: column;
		min-width: 320px;
		max-width: 720px;
		min-height: 0;
		border-inline-end: var(--w-bw) solid var(--w-line);
	}
	.reader-editor-head,
	.reader-comments-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 12px 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.reader-editor-head > div,
	.reader-comments-head > div {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	:is(.reader-editor-head, .reader-comments-head) strong {
		font: var(--w-t-subhead);
	}
	:is(.reader-editor-head, .reader-comments-head) :is(small, div + span) {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	:is(.reader-editor-head, .reader-comments-head) > span {
		color: var(--w-faint);
		font: var(--w-t-mono);
	}
	.reader-editor-title {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 12px 16px 0;
	}
	.reader-editor-title span {
		font: var(--w-t-label);
	}
	.reader-editor-pane > textarea {
		flex: 1;
		min-height: 0;
		max-height: none;
		margin: 12px 16px;
		padding: 12px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		outline: none;
		background: var(--w-sink);
		color: var(--w-text);
		font: var(--w-t-read);
		resize: none;
		tab-size: 4;
	}
	.reader-editor-pane > textarea:focus {
		border-color: var(--w-accent);
		box-shadow: var(--w-ring);
	}
	.reader-editor-pane > textarea.code-editor {
		overflow: auto;
		font: var(--w-t-mono);
		white-space: pre;
	}
	.reader-editor-foot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		min-height: 40px;
		padding: 4px 16px;
		border-top: var(--w-bw) solid var(--w-line);
		color: var(--w-faint);
		font: var(--w-t-small);
	}
	.reader-suggestion-actions {
		display: flex;
		gap: 6px;
	}
	.reader-open-suggestions {
		max-height: 180px;
		overflow: auto;
		padding: 10px 16px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.reader-open-suggestions > strong {
		display: block;
		padding-bottom: 6px;
		color: var(--w-faint);
		font: var(--w-t-kicker);
		letter-spacing: 0.12em;
		text-transform: uppercase;
	}
	.reader-suggestion-row {
		display: flex;
		align-items: center;
		gap: 4px;
		margin-inline: -8px;
		border-radius: var(--radius-sm);
	}
	.reader-suggestion-row.active {
		background: var(--w-raise);
	}
	.reader-suggestion-copy {
		display: flex;
		flex: 1;
		justify-content: space-between;
		padding: 6px 8px;
		border: 0;
		background: none;
		color: var(--w-text);
		font: var(--w-t-small);
		text-align: start;
		cursor: pointer;
	}
	.reader-suggestion-copy small {
		color: var(--w-mute);
		font: inherit;
	}

	.reader-comments-pane {
		display: flex;
		flex: 0 0 320px;
		flex-direction: column;
		min-height: 0;
		border-inline-start: var(--w-bw) solid var(--w-line);
	}
	.reader-comment-compose {
		display: grid;
		justify-items: start;
		gap: 8px;
		padding: 12px 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.reader-comments-list {
		flex: 1;
		min-height: 0;
		overflow: auto;
		padding: 0 16px;
	}
	.reader-comments-list > p {
		margin: 12px 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.reader-comments-list article {
		padding: 12px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.reader-comments-list article.resolved > p {
		color: var(--w-faint);
	}
	.reader-comments-list article p {
		margin: 4px 0 6px;
		white-space: pre-wrap;
	}
	.reader-comments-list article > .w-btn {
		margin-inline-start: -8px;
	}
	.reader-comment-meta {
		display: flex;
		align-items: center;
		justify-content: space-between;
		color: var(--w-faint);
		font: var(--w-t-small);
	}

	@media (max-width: 760px) {
		.reader-document-bar {
			flex-wrap: wrap;
			align-items: flex-start;
			padding: 6px 12px;
		}
		.reader-work-modes {
			order: 1;
		}
		.reader-document-actions {
			order: 2;
		}
		.reader-document-actions > :global(.w-btn:not(.reader-action-emphasis)) {
			display: none;
		}
	}
	@media (pointer: coarse) {
		.reader-storage-notice :global(.w-btn) {
			min-height: 44px;
		}
	}

	/* Geometry follows the space left by the shell and optional docks. */
	@container reader-workbench (max-width: 1050px) {
		.has-selection .reader-document-identity,
		.reader-local-save {
			display: none;
		}
		.has-selection .reader-document-bar {
			flex-wrap: wrap;
			row-gap: 4px;
			padding-inline-start: 12px;
		}
		.has-selection .reader-document-actions {
			flex-wrap: wrap;
		}
	}
	@container reader-workbench (max-width: 760px) {
		.reader-workbench-body:is(.editing, .commenting) {
			flex-direction: column;
		}
		.editing .reader-editor-pane {
			flex: 0 0 52%;
			width: 100%;
			min-width: 0;
			max-width: none;
			border-inline-end: 0;
			border-bottom: var(--w-bw) solid var(--w-line);
		}
		.editing .reader-workbench-reader {
			flex: 1 1 48%;
		}
		.commenting .reader-comments-pane {
			flex: 0 0 42%;
			width: 100%;
			border-inline-start: 0;
			border-top: var(--w-bw) solid var(--w-line);
		}
	}
</style>
