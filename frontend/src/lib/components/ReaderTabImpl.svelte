<script lang="ts">
	import { thing } from '$lib/context-menu/thing';
	import { openedThing } from '$lib/context-menu/openThing';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { pictureThing } from '$lib/context-menu/pictureThing';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _, currentLocale } from '$lib/i18n';
	import { onDestroy, tick, untrack } from 'svelte';
	import { get } from 'svelte/store';
	import { browser } from '$app/environment';
	import ReaderIcon from './ReaderIcon.svelte';
	import ReaderImageAnnotator from './ReaderImageAnnotator.svelte';
	import ReaderDrawnPage from './ReaderDrawnPage.svelte';
	import { BookError } from '$lib/readerEpub';
	import { isBookFile } from '$lib/bookFile';
	import ReaderImportSheet from './ReaderImportSheet.svelte';
	import './readerCode.css';
	import { openMessage } from '$lib/messageLinks';
	import { renderPost } from '$lib/posts/postHtml';
	import { getLongMessageStats } from './message/longMessagePreview';
	import { opensHidden, readableText } from './message/spoilerClick';
	import { countWords, formatSourceLabel, renderReaderHtml } from './readerTabHelpers';
	import {
		captureReaderAnchor, restoreReaderAnchor, readerBlocks, prepareReaderDocument,
		prepareReaderCodeBlocks, highlightReaderCodeBlocks, readableCode, readerText,
		highlightReaderSearch, clearReaderSearch, scrollReaderToElement, readerPageMetrics,
		type ReaderAnchor, type ReaderHeading, type ReaderCodeBlock
	} from './readerDocumentTools';
	import { flowMaps } from '$lib/flow/show';
	import { pollCards } from '$lib/polls/show';
	import { keptOf } from '$lib/readerDocuments';
	import { forwardHint } from '$lib/privacy/contentEgress';
	import { keptNow } from '$lib/readerKept';
	import { e2eeStatusRevision } from '$lib/dm/dmE2eeState';
	import {
		readerSelection, readerHistory, readerPreferences, readerProgressByDocument,
		openReaderDocument, openReaderHistoryEntry, openTemporaryReaderFile, openReaderBook,
		openReaderImagesFromFiles, clearReaderSelection, updateReaderPreferences, setReaderDocumentProgress,
		type ReaderDocumentFormat, type ReaderPreferences, type ReaderTheme, type ReaderPostTheme,
		type ReaderFontFamily, type ReaderContentWidth, type ImageFitMode, type ReadingDirection
	} from '$lib/readerWorkspace';
	import {
		readerLibrary, readerStorageNotice, saveReaderAnchor,
		addReaderBookmark, removeReaderBookmark, addReaderNote, removeReaderNote
	} from '$lib/readerLibrary';
	import { countReaderCodeLines } from '$lib/readerCode';
	import { channels, currentChannel } from '$lib/channelStore';
	import { openLoreSurface } from '$lib/loreWorkspace';

	/** For a post: brings the bar for editing, suggesting and commenting. */
	let { onedit }: { onedit?: () => void } = $props();

	let root = $state<HTMLElement | null>(null);
	let viewport = $state<HTMLDivElement | null>(null);
	let body = $state<HTMLDivElement | null>(null);
	let fileInput = $state<HTMLInputElement | null>(null);
	let imageInput = $state<HTMLInputElement | null>(null);
	let searchInput = $state<HTMLInputElement | null>(null);
	let lightbox = $state<HTMLDialogElement | null>(null);
	let lightboxIndex = $state<number | null>(null);
	let systemDark = $state(false);
	let focusMode = $state(false);
	let settingsOpen = $state(false);
	let sidebarOpen = $state(false);
	let sidebarTab = $state<'contents' | 'code' | 'notes' | 'bookmarks'>('contents');
	let layout = $state<'scroll' | 'paged'>('scroll');
	let importPanelOpen = $state(false);
	let importTitle = $state('');
	let importContent = $state('');
	let importFormat = $state<ReaderDocumentFormat>('markdown');
	let busy = $state(false);
	let error = $state('');
	let outline = $state<ReaderHeading[]>([]);
	let codeBlocks = $state<ReaderCodeBlock[]>([]);
	let activeHeading = $state('');
	let activeCode = $state('');
	let wordCount = $state(0);
	let contentHasTitle = $state(false);
	let progress = $state(0);
	let currentPage = $state(1);
	let totalPages = $state(1);
	let atStart = $state(true);
	let atEnd = $state(false);
	let lastAnchor = $state<ReaderAnchor>({ block: 0, offset: 0, progress: 0 });
	let noteDraft = $state('');
	let noteAnchor = $state<ReaderAnchor | null>(null);
	let searchOpen = $state(false);
	let query = $state('');
	let searchGroups = $state.raw<HTMLElement[][]>([]);
	let searchIndex = $state(0);
	let blocks: HTMLElement[] = [];
	let activeDocumentKey = '';
	let restoring = false;
	let scrollFrame = 0;
	let saveTimer: ReturnType<typeof setTimeout> | undefined;

	const isImageMode = $derived($readerSelection?.contentType === 'images');
	const isCodeDocument = $derived($readerSelection?.format === 'code');
	const images = $derived($readerSelection?.images || []);
	const imageThing = (image: (typeof images)[number], index: number) => pictureThing({
		title: image.alt || $_('rann.image_n', { values: { n: index + 1 } }), url: image.url, open: () => { lightboxIndex = index; }
	});
	const textLayout = $derived(isCodeDocument ? 'scroll' : layout);
	const isPrinted = $derived(!!images[0]?.draw);
	const horizontal = $derived(isImageMode ? $readerPreferences.readingDirection === 'horizontal' : textLayout === 'paged');
	const post = $derived($readerSelection?.post);
	// A map in a kept message is not sent on from here either, for the reason it has in its room right now.
	const origin = $derived($readerSelection ? keptOf($readerSelection) : null);
	const kept = $derived(keptNow(origin, $channels, $e2eeStatusRevision));
	const page = $derived($readerSelection && post ? renderPost($readerSelection.content, post.pictures, $_('messages.media.click_enlarge'), { remoteMedia: $readerSelection.remoteMedia !== false }) : null);
	const html = $derived(page ? page.body : $readerSelection && !isImageMode ? renderReaderHtml($readerSelection.content, $readerSelection.format, { remoteMedia: $readerSelection.remoteMedia !== false }) : '');
	const theme = $derived(post ? $readerPreferences.postTheme : $readerPreferences.theme === 'auto' ? (systemDark ? 'night' : 'paper') : $readerPreferences.theme);
	const record = $derived($readerSelection ? $readerLibrary[$readerSelection.docKey] : undefined);
	const bookmarks = $derived(record?.bookmarks || []);
	const notes = $derived(record?.notes || []);
	const currentBookmark = $derived(bookmarks.find((mark) => mark.anchor.block === lastAnchor.block && Math.abs(mark.anchor.offset - lastAnchor.offset) < 0.05));
	// A post says the same time here as in the room.
	const minutes = $derived(post ? getLongMessageStats($readerSelection?.content ?? '').readMinutes : Math.max(1, Math.ceil(wordCount / 220)));
	const hasProjectContext = $derived($channels.some((channel) => channel.id === $currentChannel && channel.type === 'lore'));
	const displayTitle = $derived(post ? $readerSelection?.title ?? '' : isCodeDocument
		? ($readerSelection?.title || $_('rti.untitled_source'))
		: ($readerSelection?.title || '').replace(/\.(txt|text|md|markdown|html|htm)$/i, '').replace(/_/g, ' '));

	$effect(() => {
		if (!browser) return;
		const media = window.matchMedia('(prefers-color-scheme: dark)');
		systemDark = media.matches;
		const update = (event: MediaQueryListEvent) => { systemDark = media.matches; };
		media.addEventListener('change', update);
		try { layout = localStorage.getItem('wabi:reader:layout:v1') === 'paged' ? 'paged' : 'scroll'; } catch { /* optional preference */ }
		return () => media.removeEventListener('change', update);
	});

	let lightboxDrawn = $state('');
	$effect(() => {
		const draw = lightboxIndex === null ? undefined : images[lightboxIndex]?.draw;
		if (!draw) return;
		const stop = new AbortController();
		let url = '';
		draw(stop.signal).then((made) => { url = made; if (stop.signal.aborted) URL.revokeObjectURL(made); else lightboxDrawn = made; }, () => {});
		return () => { stop.abort(); lightboxDrawn = ''; if (url) URL.revokeObjectURL(url); };
	});

	$effect(() => {
		const isPost = !!post;
		// A post has its sections in the margin.
		if (root) untrack(() => { sidebarOpen = !isPost && (root?.clientWidth || 0) >= 980; });
	});

	$effect(() => {
		const selection = $readerSelection;
		const view = viewport;
		const content = body;
		const projectContext = hasProjectContext;
		html;
		if (!selection || !view || (selection.contentType !== 'images' && !content)) return;
		return untrack(() => {
			let cancelled = false, endColors = () => {};
			clearTimeout(saveTimer);
			activeDocumentKey = selection.docKey;
			restoring = true;
			noteDraft = '';
			noteAnchor = null;
			query = '';
			searchGroups = [];
			lightboxIndex = null;
			activeHeading = '';
			activeCode = '';
			const saved = get(readerLibrary)[selection.docKey]?.anchor || {
				block: -1, offset: 0, progress: get(readerProgressByDocument)[selection.docKey] || 0
			};
			lastAnchor = saved;
			void tick().then(async () => {
				if (cancelled) return;
				wordCount = content ? countWords(readerText(content)) : 0;
				outline = content ? prepareReaderDocument(content) : [];
				codeBlocks = content ? prepareReaderCodeBlocks(content, selection.format, selection.language, projectContext) : [];
				if (content && codeBlocks.length) endColors = highlightReaderCodeBlocks(content);
				blocks = content ? readerBlocks(content) : Array.from(view.querySelectorAll<HTMLElement>('.reader-image-page'));
				contentHasTitle = !!content?.querySelector('h1');
				if (selection.format === 'code' && codeBlocks.length) sidebarTab = 'code';
				else if (sidebarTab === 'code' && !codeBlocks.length) sidebarTab = 'contents';
				await tick();
				if (cancelled) return;
				restoreReaderAnchor(view, blocks, saved, horizontal);
				updateMetrics();
				requestAnimationFrame(() => { if (!cancelled) { restoring = false; rememberPosition(); } });
			});
			return () => {
				cancelled = true;
				endColors();
				clearTimeout(saveTimer);
				if (activeDocumentKey === selection.docKey) persistPosition();
			};
		});
	});

	// Resizing a dock, revealing tools, or entering focus mode must not lose the passage.
	$effect(() => {
		const view = viewport;
		if (!view) return;
		let width = view.clientWidth;
		let height = view.clientHeight;
		let frame = 0;
		const observer = new ResizeObserver(() => {
			if (width === view.clientWidth && height === view.clientHeight) return;
			width = view.clientWidth;
			height = view.clientHeight;
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				if (!restoring) restoreReaderAnchor(view, blocks, lastAnchor, horizontal);
				updateMetrics();
			});
		});
		observer.observe(view);
		return () => { observer.disconnect(); cancelAnimationFrame(frame); };
	});

	$effect(() => {
		const content = body;
		const needle = searchOpen ? query : '';
		html;
		if (!content) return;
		const timer = setTimeout(() => {
			searchGroups = highlightReaderSearch(content, needle);
			searchIndex = 0;
			if (searchGroups.length) showSearchMatch(0);
		}, 160);
		return () => { clearTimeout(timer); clearReaderSearch(content); };
	});

	$effect(() => {
		if (lightboxIndex !== null && lightbox && !lightbox.open) lightbox.showModal();
	});

	onDestroy(() => {
		clearTimeout(saveTimer);
		if (browser) cancelAnimationFrame(scrollFrame);
		persistPosition();
	});

	function updateMetrics(): void {
		if (!viewport) return;
		const size = horizontal ? viewport.clientWidth : viewport.clientHeight;
		const extent = horizontal ? viewport.scrollWidth : viewport.scrollHeight;
		const position = horizontal ? viewport.scrollLeft : viewport.scrollTop;
		const max = Math.max(0, extent - size);
		progress = max > 0 ? Math.round(Math.max(0, Math.min(1, position / max)) * 100) : 0;
		atStart = position <= 2;
		atEnd = position >= max - 2;
		if (horizontal) {
			const pages = readerPageMetrics(position, extent, size);
			currentPage = pages.current;
			totalPages = isImageMode ? images.length : pages.total;
		} else if (isImageMode) {
			const view = viewport.getBoundingClientRect();
			const index = blocks.findIndex((block) => block.getBoundingClientRect().bottom > view.top + size / 2);
			currentPage = index < 0 ? Math.max(1, images.length) : index + 1;
			totalPages = images.length;
		}
	}

	function currentAnchor(): ReaderAnchor {
		return viewport ? captureReaderAnchor(viewport, blocks, horizontal) : lastAnchor;
	}

	function findDocumentElement(id: string): HTMLElement | undefined {
		return Array.from(body?.querySelectorAll<HTMLElement>('[id]') || []).find((el) => el.id === id);
	}

	function rememberPosition(): void {
		if (restoring || !viewport || !activeDocumentKey) return;
		lastAnchor = currentAnchor();
		const currentBlock = blocks[lastAnchor.block];
		if (currentBlock && body) {
			let foundHeading = '';
			for (const heading of outline) {
				const el = findDocumentElement(heading.id);
				if (el && (el === currentBlock || !!(el.compareDocumentPosition(currentBlock) & Node.DOCUMENT_POSITION_FOLLOWING))) foundHeading = heading.id;
			}
			activeHeading = foundHeading;
			let foundCode = '';
			for (const code of codeBlocks) {
				const el = findDocumentElement(code.id);
				if (el && (el === currentBlock || !!(el.compareDocumentPosition(currentBlock) & Node.DOCUMENT_POSITION_FOLLOWING))) foundCode = code.id;
			}
			activeCode = foundCode;
		}
		persistPosition();
	}

	function persistPosition(): void {
		if (!activeDocumentKey) return;
		saveReaderAnchor(activeDocumentKey, { ...lastAnchor });
		setReaderDocumentProgress(activeDocumentKey, lastAnchor.progress);
	}

	function handleScroll(): void {
		if (!scrollFrame) scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; updateMetrics(); });
		clearTimeout(saveTimer);
		saveTimer = setTimeout(rememberPosition, 250);
	}

	async function changePreferences(next: Partial<ReaderPreferences>): Promise<void> {
		const anchor = currentAnchor();
		lastAnchor = anchor;
		updateReaderPreferences(next);
		await tick();
		if (viewport) restoreReaderAnchor(viewport, blocks, anchor, horizontal);
		updateMetrics();
	}

	function nextTheme(): void {
		if (post) {
			const themes: ReaderPostTheme[] = ['wabi', 'paper', 'sepia', 'night'];
			void changePreferences({ postTheme: themes[(themes.indexOf($readerPreferences.postTheme) + 1) % themes.length] });
			return;
		}
		const themes: ReaderTheme[] = ['paper', 'sepia', 'night'];
		void changePreferences({ theme: themes[(themes.indexOf(theme as ReaderTheme) + 1) % themes.length] });
	}

	async function toggleLayout(): Promise<void> {
		const anchor = currentAnchor();
		lastAnchor = anchor;
		layout = layout === 'scroll' ? 'paged' : 'scroll';
		try { localStorage.setItem('wabi:reader:layout:v1', layout); } catch { /* optional preference */ }
		await tick();
		// A flow map is another element now.
		if (body && !isImageMode) blocks = readerBlocks(body);
		if (viewport) restoreReaderAnchor(viewport, blocks, anchor, horizontal);
		updateMetrics();
	}

	function movePage(direction: number): void {
		if (!viewport) return;
		if (horizontal) viewport.scrollTo({ left: Math.max(0, (currentPage - 1 + direction) * viewport.clientWidth) });
		else if (isImageMode) {
			const target = blocks[Math.max(0, Math.min(blocks.length - 1, currentPage - 1 + direction))];
			if (target) scrollReaderToElement(viewport, target, false);
		} else viewport.scrollBy({ top: direction * viewport.clientHeight * 0.85 });
	}

	function seek(value: number): void {
		if (!viewport) return;
		const ratio = Math.max(0, Math.min(1, value / 100));
		if (horizontal) {
			viewport.scrollTo({ left: Math.round(ratio * Math.max(0, totalPages - 1)) * viewport.clientWidth });
		} else viewport.scrollTo({ top: ratio * (viewport.scrollHeight - viewport.clientHeight) });
		updateMetrics();
		rememberPosition();
	}

	function jump(anchor: ReaderAnchor): void {
		if (!viewport) return;
		restoreReaderAnchor(viewport, blocks, anchor, horizontal);
		updateMetrics();
		rememberPosition();
		if ((root?.clientWidth || 0) < 980) sidebarOpen = false;
		viewport.focus({ preventScroll: true });
	}

	function goToHeading(id: string): void {
		const el = findDocumentElement(id);
		if (!el || !viewport) return;
		scrollReaderToElement(viewport, el, horizontal);
		activeHeading = id;
		if ((root?.clientWidth || 0) < 980) sidebarOpen = false;
		viewport.focus({ preventScroll: true });
	}

	function goToCode(id: string): void {
		const el = findDocumentElement(id);
		if (!el || !viewport) return;
		scrollReaderToElement(viewport, el, horizontal);
		activeCode = id;
		if ((root?.clientWidth || 0) < 980) sidebarOpen = false;
		viewport.focus({ preventScroll: true });
	}

	function toggleBookmark(): void {
		if (!$readerSelection) return;
		const anchor = currentAnchor();
		lastAnchor = anchor;
		const existing = bookmarks.find((mark) => mark.anchor.block === anchor.block && Math.abs(mark.anchor.offset - anchor.offset) < 0.05);
		if (existing) removeReaderBookmark($readerSelection.docKey, existing.id);
		else {
			const label = isImageMode ? $_(isPrinted ? 'rti.page_n' : 'rann.image_n', { values: { n: currentPage } }) : ((blocks[anchor.block] && readableText(blocks[anchor.block]).trim().slice(0, 100)) || displayTitle);
			addReaderBookmark($readerSelection.docKey, label, anchor);
		}
	}

	function saveNote(): void {
		if (!$readerSelection || !noteDraft.trim()) return;
		addReaderNote($readerSelection.docKey, noteDraft, noteAnchor || currentAnchor());
		noteDraft = '';
		noteAnchor = null;
	}

	async function openSearch(): Promise<void> {
		searchOpen = true;
		settingsOpen = false;
		await tick();
		searchInput?.focus();
		searchInput?.select();
	}

	function showSearchMatch(index: number): void {
		if (!searchGroups.length || !viewport) return;
		searchGroups[searchIndex]?.forEach((mark) => mark.classList.remove('reader-search-current'));
		searchIndex = (index + searchGroups.length) % searchGroups.length;
		const group = searchGroups[searchIndex];
		group.forEach((mark) => mark.classList.add('reader-search-current'));
		if (group[0]) scrollReaderToElement(viewport, group[0], horizontal);
	}

	function returnHome(): void {
		rememberPosition();
		clearReaderSelection();
		searchOpen = false;
		settingsOpen = false;
		focusMode = false;
	}

	function openPaste(format: ReaderDocumentFormat = 'text'): void {
		importFormat = format;
		importPanelOpen = true;
	}

	function closeImport(): void {
		importPanelOpen = false;
		importTitle = '';
		importContent = '';
	}

	function submitImport(): void {
		if (!importContent.trim()) return;
		rememberPosition();
		openReaderDocument(importTitle.trim() || $_('rti.pasted_doc'), importContent, importFormat, 'pasted');
		closeImport();
	}

	async function handleFileChange(event: Event): Promise<void> {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		error = '';
		if (isBookFile(file.name)) {
			busy = true;
			try {
				rememberPosition();
				const missing = await openReaderBook(file, file.name, (n) => $_('rti.page_n', { values: { n } }));
				if (missing) error = $_('rti.pictures_missing', { values: { n: missing } });
			} catch (problem) { console.warn('[Reader] Could not open the book', (problem as Error)?.cause ?? problem); error = $_(`rti.book_${problem instanceof BookError ? problem.problem : 'damaged'}`, { values: { name: file.name } }); }
			finally { busy = false; }
			return;
		}
		if (file.size > 20 * 1024 * 1024) { error = $_('rti.too_large'); return; }
		// The rest is text. An office file or a picture would be a page of signs.
		if (new Uint8Array(await file.slice(0, 4096).arrayBuffer()).includes(0) || /\.(docx?|odt|zip)$/i.test(file.name)) { error = $_('rti.not_text', { values: { name: file.name } }); return; }
		busy = true;
		try { rememberPosition(); await openTemporaryReaderFile(file); }
		catch { error = $_('rti.read_failed'); }
		finally { busy = false; }
	}

	async function handleImages(event: Event): Promise<void> {
		const input = event.currentTarget as HTMLInputElement;
		if (!input.files?.length) return;
		busy = true;
		error = '';
		try {
			rememberPosition();
			// Keep the FileList alive until the importer has consumed it.
			await openReaderImagesFromFiles(input.files.length === 1 ? input.files[0].name : $_('rti.image_collection'), input.files);
		} catch { error = $_('rti.images_failed'); }
		finally { input.value = ''; busy = false; }
	}

	async function handleArticleClick(event: MouseEvent): Promise<void> {
		if (!(event.target instanceof Element)) return;
		const picture = event.target.closest<HTMLElement>('[data-post-picture]');
		if (picture) { lightboxIndex = Number(picture.dataset.postPicture); return; }
		const project = event.target.closest<HTMLButtonElement>('.reader-code-project');
		if (project) {
			openLoreSurface();
			return;
		}
		const copy = event.target.closest<HTMLButtonElement>('.reader-code-copy');
		if (copy) {
			const pre = copy.closest('pre');
			try { await navigator.clipboard.writeText(pre ? readableCode(pre) : ''); copy.textContent = $_('lpanel.copied'); }
			catch { copy.textContent = $_('rti.copy_failed'); }
			setTimeout(() => { if (copy.isConnected) copy.textContent = $_('lore_viewer.copy'); }, 1500);
			return;
		}
		const link = event.target.closest<HTMLAnchorElement>('a[href^="#"]');
		if (link) {
			event.preventDefault();
			try { goToHeading(decodeURIComponent(link.hash.slice(1))); } catch { /* malformed source link */ }
		}
	}

	function handleKeydown(event: KeyboardEvent): void {
		if (event.defaultPrevented || !root?.getClientRects().length || importPanelOpen || lightboxIndex !== null) return;
		const target = event.target instanceof HTMLElement ? event.target : null;
		if (target && !root.contains(target) && target !== document.body) return;
		if (event.key === 'Escape') {
			if (settingsOpen) settingsOpen = false;
			else if (searchOpen) { searchOpen = false; viewport?.focus(); }
			else if (focusMode) focusMode = false;
			else if (sidebarOpen && (root.clientWidth < 980)) sidebarOpen = false;
			return;
		}
		if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f' && !isImageMode && $readerSelection) {
			event.preventDefault(); void openSearch(); return;
		}
		if (event.ctrlKey || event.metaKey || event.altKey || target?.closest('input,textarea,select,[contenteditable="true"]')) return;
		if (event.key.toLowerCase() === 'f' && $readerSelection) { focusMode = !focusMode; settingsOpen = false; return; }
		if (target?.closest('button,a,summary')) return;
		if (event.key === 'PageDown' || event.key === 'PageUp' || (horizontal && ['ArrowLeft', 'ArrowRight', ' '].includes(event.key))) {
			event.preventDefault(); movePage(event.key === 'PageUp' || event.key === 'ArrowLeft' || event.shiftKey ? -1 : 1);
		} else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); seek(event.key === 'Home' ? 0 : 100); }
	}
</script>

<svelte:window onkeydown={handleKeydown} onpagehide={persistPosition} />

<section bind:this={root} class="reader-shell reader-redesign" class:reader-focused={focusMode} class:sidebar-open={sidebarOpen} class:reader-code-document={isCodeDocument} class:reader-post={!!post}
	data-reader-theme={theme} aria-label="Reader"
	style={`--reader-font-size:${$readerPreferences.fontSize}px;--reader-line-height:${$readerPreferences.lineHeight};--reader-measure:${$readerPreferences.contentWidth === 'narrow' ? '54ch' : $readerPreferences.contentWidth === 'wide' ? '78ch' : '66ch'};`}
	class:reader-sans={(post ? $readerPreferences.postFont : $readerPreferences.fontFamily) === 'sans'}>
	<!-- Home has its own Open actions, and the stage bar already says Reader. -->
	{#if $readerSelection}
	<header class="reader-toolbar">
		<div class="reader-breadcrumb">
			{#if post}
				<button type="button" class="reader-home-button reader-room" title={$_('rti.back_to_message')} onclick={() => openMessage(post.roomId, post.messageId)}><ReaderIcon name="left" /><span>{post.room || $_('rti.back_to_message')}</span></button>
			{:else}
				<button type="button" class="reader-home-button" onclick={returnHome} title={$_('rti.reader_home')}><ReaderIcon name="book" /><span>{$_('places.reader')}</span></button>
				<span class="reader-breadcrumb-slash" aria-hidden="true">/</span><span class="reader-filename" title={$readerSelection.title}>{$readerSelection.title}</span>
			{/if}
		</div>
		<div class="reader-toolbar-actions">
				{#if !isImageMode}<button type="button" class="reader-search-trigger" onclick={openSearch} aria-label={$_('rti.search_doc_aria')} title={$_('rti.search_doc_title')}><ReaderIcon name="search" /><span>{$_('rti.search_doc_btn')}</span></button>{/if}
				<button type="button" class="reader-tool" aria-label={$_('rti.reading_settings')} title={$_('rti.reading_settings')} aria-expanded={settingsOpen} onclick={() => { settingsOpen = !settingsOpen; }}><span class="reader-type-icon">Aa</span></button>
				<button type="button" class="reader-tool" aria-label={$_('rti.cycle_theme')} title={$_('rti.cycle_theme_title')} onclick={nextTheme}><ReaderIcon name="theme" /></button>
				{#if !isImageMode && !isCodeDocument}<button type="button" class="reader-tool" aria-label={layout === 'scroll' ? $_('rti.paged_switch') : $_('rti.scroll_switch')} title={layout === 'scroll' ? $_('rti.paged_reading') : $_('rti.continuous_scrolling')} onclick={toggleLayout}><ReaderIcon name={layout === 'scroll' ? 'pages' : 'scroll'} /></button>{/if}
				<button type="button" class="reader-tool" class:active={!!currentBookmark} aria-pressed={!!currentBookmark} aria-label={currentBookmark ? $_('rti.remove_bookmark_here') : $_('rti.bookmark_here')} title={$_('rti.bookmark_here')} onclick={toggleBookmark}><ReaderIcon name="bookmark" /></button>
				{#if onedit}<button type="button" class="reader-tool" aria-label={$_('rti.work_on_post')} title={$_('rti.work_on_post')} onclick={onedit}><ReaderIcon name="edit" /></button>{/if}
				<button type="button" class="reader-tool" aria-label={focusMode ? $_('rti.exit_focus_aria') : $_('rti.enter_focus_aria')} title={$_('rti.focus_title')} aria-pressed={focusMode} onclick={() => { lastAnchor = currentAnchor(); focusMode = !focusMode; }}><ReaderIcon name="focus" /></button>
				<button type="button" class="reader-tool" aria-label={$_('rti.sidebar_toggle')} title={$_('rti.sidebar_title')} aria-expanded={sidebarOpen} onclick={() => { lastAnchor = currentAnchor(); sidebarOpen = !sidebarOpen; }}><ReaderIcon name="contents" /></button>
				<ThingDots class="reader-tool" size={18} thing={{ kind: 'document', title: $readerSelection.title, actions: () => ({ copyText: isImageMode ? null : $readerSelection?.content || null }) }} />
			{#if post}<button type="button" class="reader-tool" aria-label={$_('rti.reader_home')} title={$_('rti.reader_home')} onclick={returnHome}><ReaderIcon name="book" /></button>
			{:else}<button type="button" class="reader-open-button" onclick={() => fileInput?.click()} disabled={busy}><ReaderIcon name="file" /><span>{$_('common.open')}</span></button>{/if}
		</div>
	</header>
	{/if}

	{#if focusMode}<button type="button" class="reader-exit-focus" onclick={() => { focusMode = false; }}><ReaderIcon name="close" size={15} />{$_('rti.exit_focus')}<span>{$_('rti.esc')}</span></button>{/if}

	{#if settingsOpen && $readerSelection}
		<section class="reader-settings-panel" aria-label="Reading settings">
			<div class="reader-panel-heading"><h2>{$_('rti.reading_settings')}</h2><button class="reader-tool" type="button" aria-label={$_('rti.close_settings')} onclick={() => { settingsOpen = false; }}><ReaderIcon name="close" /></button></div>
			{#if post}<label class="reader-field">{$_('settings.appearance.theme')}<select value={$readerPreferences.postTheme} onchange={(e) => changePreferences({ postTheme: e.currentTarget.value as ReaderPostTheme })}><option value="wabi">{$_('rti.like_wabi')}</option><option value="paper">{$_('wb.paper')}</option><option value="sepia">{$_('rti.sepia')}</option><option value="night">{$_('rti.night')}</option></select></label>
			{:else}<label class="reader-field">{$_('settings.appearance.theme')}<select value={$readerPreferences.theme} onchange={(e) => changePreferences({ theme: e.currentTarget.value as ReaderTheme })}><option value="paper">{$_('wb.paper')}</option><option value="sepia">{$_('rti.sepia')}</option><option value="night">{$_('rti.night')}</option><option value="auto">{$_('rti.follow_system')}</option></select></label>{/if}
			{#if isImageMode}
				<label class="reader-field">{$_('rti.image_size')}<select value={$readerPreferences.imageFit} onchange={(e) => changePreferences({ imageFit: e.currentTarget.value as ImageFitMode })}><option value="width">{$_('rti.fit_width')}</option><option value="height">{$_('rti.fit_height')}</option><option value="original">{$_('rti.original_size')}</option></select></label>
				<label class="reader-field">{$_('rti.reading_direction')}<select value={$readerPreferences.readingDirection} onchange={(e) => changePreferences({ readingDirection: e.currentTarget.value as ReadingDirection })}><option value="horizontal">{$_('rti.horizontal_pages')}</option><option value="ltr">{$_('rti.vertical_ltr')}</option><option value="rtl">{$_('rti.vertical_rtl')}</option></select></label>
			{:else}
				{#if !isCodeDocument}<label class="reader-field">{$_('rti.typeface')}<select value={post ? $readerPreferences.postFont : $readerPreferences.fontFamily} onchange={(e) => changePreferences({ [post ? 'postFont' : 'fontFamily']: e.currentTarget.value as ReaderFontFamily })}><option value="serif">{$_('rti.literary_serif')}</option><option value="sans">{$_('rti.clean_sans')}</option></select></label>{/if}
				<label class="reader-field">{$_('settings.appearance.text_size')} <span>{$readerPreferences.fontSize}px</span><input aria-label={$_('settings.appearance.text_size')} type="range" min="14" max="28" step="1" value={$readerPreferences.fontSize} oninput={(e) => changePreferences({ fontSize: Number(e.currentTarget.value) })} /></label>
				<label class="reader-field">{$_('rti.line_spacing')} <span>{$readerPreferences.lineHeight.toFixed(2)}</span><input aria-label={$_('rti.line_spacing')} type="range" min="1.35" max="2.3" step="0.05" value={$readerPreferences.lineHeight} oninput={(e) => changePreferences({ lineHeight: Number(e.currentTarget.value) })} /></label>
				{#if !isCodeDocument}<label class="reader-field">{$_('rti.reading_width')}<select value={$readerPreferences.contentWidth} onchange={(e) => changePreferences({ contentWidth: e.currentTarget.value as ReaderContentWidth })}><option value="narrow">{$_('rti.narrow')}</option><option value="medium">{$_('rti.comfortable')}</option><option value="wide">{$_('rti.wide')}</option></select></label>{/if}
				<p class="reader-panel-hint">{isCodeDocument ? $_('rti.hint_code') : $_('rti.hint_focus')}<br />{$_('rti.hint_find')}<br />{$_('rti.hint_pages')}</p>
			{/if}
		</section>
	{/if}

	{#if searchOpen && $readerSelection && !isImageMode}
		<div class="reader-search-bar" role="search" aria-label={$_('rti.find_bar')}>
			<ReaderIcon name="search" /><input bind:this={searchInput} bind:value={query} aria-label={$_('rti.find_text')} placeholder={$_('rti.find_ph')} onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); showSearchMatch(searchIndex + (e.shiftKey ? -1 : 1)); } }} />
			<span class="reader-search-count" role="status">{query.trim() ? (searchGroups.length ? `${searchIndex + 1} / ${searchGroups.length}${searchGroups.length === 1000 ? $_('rti.limit') : ''}` : $_('rti.no_matches')) : ''}</span>
			<button type="button" class="reader-tool" disabled={!searchGroups.length} aria-label={$_('rti.prev_match')} onclick={() => showSearchMatch(searchIndex - 1)}><ReaderIcon name="left" /></button><button type="button" class="reader-tool" disabled={!searchGroups.length} aria-label={$_('rti.next_match')} onclick={() => showSearchMatch(searchIndex + 1)}><ReaderIcon name="right" /></button><button type="button" class="reader-tool" aria-label={$_('rti.close_search')} onclick={() => { searchOpen = false; viewport?.focus(); }}><ReaderIcon name="close" /></button>
		</div>
	{/if}

	{#if error || $readerStorageNotice}<div class="reader-notice" role="status">{error || $readerStorageNotice}{#if error}<button type="button" class="reader-tool" aria-label={$_('wb.dismiss_error')} onclick={() => { error = ''; }}><ReaderIcon name="close" /></button>{/if}</div>{/if}

	{#if $readerSelection}
		<div class="reader-workspace">
			<!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable reading region must be keyboard-focusable.) -->
			<div bind:this={viewport} class="reader-viewport" class:reader-paged={!isImageMode && textLayout === 'paged'} class:reader-images={isImageMode} class:reader-horizontal={isImageMode && horizontal} tabindex="0" role="region" aria-label={$readerSelection.title} onscroll={handleScroll}>
				{#if isImageMode}
					<div class="reader-gallery" data-fit={$readerPreferences.imageFit} dir={$readerPreferences.readingDirection === 'rtl' ? 'rtl' : 'ltr'}>
						{#each images as image, index (`${index}:${image.url}`)}
							<figure class="reader-image-page" use:thing={image.draw ? null : imageThing(image, index)}>{#if image.draw}<ReaderDrawnPage {image} pageIndex={index} documentKey={$readerSelection.docKey} onopen={() => { lightboxIndex = index; }} />{:else}<ReaderImageAnnotator {image} pageIndex={index} documentKey={$readerSelection.docKey} on:open={() => { lightboxIndex = index; }} />{/if}<figcaption>{index + 1} / {images.length}<span>{image.alt}</span></figcaption></figure>
						{/each}
					</div>
				{:else}
					<div class="reader-paper">
						<article class="reader-prose">
							{#if page?.cover}
								<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events (The picture is a real button.) -->
								<div class="post-cover" onclick={handleArticleClick}>{@html page.cover}</div>
							{/if}
							<header class="reader-document-header">
								{#if post || !contentHasTitle}<h1>{displayTitle}</h1>{/if}
								<div class="reader-document-meta">
									{#if post}
										<span class="post-author">{post.author}</span><time datetime={new Date(post.at).toISOString()}>{new Date(post.at).toLocaleDateString($currentLocale, { day: 'numeric', month: 'long', year: 'numeric' })}</time><span>{$_('rti.min_read', { values: { n: minutes } })}</span>
									{:else if isCodeDocument}
										<span>{(codeBlocks[0]?.lineCount || 0).toLocaleString()} {(codeBlocks[0]?.lineCount || 0) === 1 ? $_('rti.line') : $_('rti.lines')}</span><span>{codeBlocks[0]?.label || $_('rti.code')}</span><span>{formatSourceLabel($readerSelection.source)}</span>
									{:else}
										<span>{$_('rti.words', { values: { n: wordCount.toLocaleString() } })}</span><span>{$_('rti.min_read', { values: { n: minutes } })}</span><span>{formatSourceLabel($readerSelection.source)}</span>{#if codeBlocks.length}<span>{codeBlocks.length === 1 ? $_('rti.block_one') : $_('rti.block_other', { values: { n: codeBlocks.length } })}</span>{/if}
									{/if}
								</div>
							</header>
							<!-- The delegated handler only enhances real links and real code action buttons. -->
							<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events (Delegated clicks originate from native links and buttons, which already support keyboard activation.) -->
							<div class="reader-document-body" bind:this={body} use:opensHidden={{ label: $_('gallery.show_spoiler') }} use:flowMaps={{ html, mode: horizontal ? 'card' : 'page', kept: kept && (origin?.roomId ? forwardHint(kept) : $_('flow.kept_unknown')) }} use:pollCards={{ html, canVote: false }} onclick={handleArticleClick}>{@html html}</div>
						</article>
						{#if post && outline.length > 1 && textLayout === 'scroll' && !sidebarOpen}
							<nav class="post-margin" aria-label={$_('rti.toc_aria')}>{#each outline as heading (heading.id)}<button type="button" class:active={activeHeading === heading.id} aria-current={activeHeading === heading.id ? 'true' : undefined} onclick={() => goToHeading(heading.id)}>{heading.label}{#if heading.count}<span>{heading.count}</span>{/if}</button>{/each}</nav>
						{/if}
					</div>
				{/if}
			</div>

			{#if sidebarOpen && !focusMode}
				<aside class="reader-sidebar" aria-label={$_('rti.tools_aria')}>
					<div class="reader-sidebar-tabs" role="group" aria-label={$_('rti.choose_tool')}>
						<button type="button" class:active={sidebarTab === 'contents'} aria-pressed={sidebarTab === 'contents'} onclick={() => { sidebarTab = 'contents'; }}><ReaderIcon name="contents" size={16} /><span>{$_('office.editor.contents')}</span></button>
						{#if codeBlocks.length}<button type="button" class:active={sidebarTab === 'code'} aria-pressed={sidebarTab === 'code'} onclick={() => { sidebarTab = 'code'; }}><ReaderIcon name="code" size={16} /><span>Code</span></button>{/if}
						<button type="button" class:active={sidebarTab === 'notes'} aria-pressed={sidebarTab === 'notes'} onclick={() => { sidebarTab = 'notes'; }}><ReaderIcon name="notes" size={16} /><span>{$_('places.notes')}</span></button>
						<button type="button" class:active={sidebarTab === 'bookmarks'} aria-pressed={sidebarTab === 'bookmarks'} onclick={() => { sidebarTab = 'bookmarks'; }}><ReaderIcon name="bookmark" size={16} /><span>{$_('rti.bookmarks')}</span></button>
						<button type="button" class="reader-sidebar-close" aria-label={$_('rti.close_sidebar')} onclick={() => { sidebarOpen = false; }}><ReaderIcon name="close" size={16} /></button>
					</div>
					<div class="reader-sidebar-content">
						{#if sidebarTab === 'contents'}
							{#if isImageMode}
								<h2 class="reader-section-label">{isPrinted ? $_('office.editor.contents') : $_('gallery.filter_images')}</h2>{#each images as image, index}<button class="reader-outline-item" class:active={currentPage === index + 1} type="button" onclick={() => { const target = blocks[index]; if (target && viewport) scrollReaderToElement(viewport, target, horizontal); }}><span>{index + 1}.</span>{image.alt || $_('rann.image_n', { values: { n: index + 1 } })}</button>{/each}
							{:else if outline.length}
								<nav aria-label={$_('rti.toc_aria')}>{#each outline as heading}<button type="button" class="reader-outline-item" class:active={activeHeading === heading.id} style:--outline-indent={`${Math.min(3, heading.level - 1) * 12}px`} onclick={() => goToHeading(heading.id)}>{heading.label}{#if heading.count}<small>{heading.count}</small>{/if}</button>{/each}</nav>
							{:else}<h2 class="reader-section-label">{$_('office.editor.contents')}</h2><p class="reader-panel-hint">{$_('rti.no_headings')}</p><button class="reader-secondary-button" type="button" onclick={() => seek(0)}>{$_('rti.back_begin')}</button>{/if}
						{:else if sidebarTab === 'code'}
							<h2 class="reader-section-label">{$_('rti.code_in_doc')}</h2>
							{#if hasProjectContext}
								<button type="button" class="reader-secondary-button reader-code-project-handoff" onclick={openLoreSurface}><ReaderIcon name="code" size={16} />{$_('rti.open_project')}</button>
								<p class="reader-panel-hint">{$_('rti.project_hint')}</p>
							{:else}
								<p class="reader-panel-hint">{$_('rti.no_project_hint')}</p>
							{/if}
							<nav class="reader-code-nav-list" aria-label={$_('rti.code_blocks_aria')}>
								{#each codeBlocks as code, index (code.id)}
									<button type="button" class="reader-code-nav-item" class:active={activeCode === code.id} onclick={() => goToCode(code.id)}>
										<span class="reader-code-nav-top"><span class="reader-code-language">{index + 1}. {code.label}</span><small>{code.lineCount} {code.lineCount === 1 ? 'line' : 'lines'}</small></span>
										<span class="reader-code-nav-preview">{code.preview}</span>
									</button>
								{/each}
							</nav>
						{:else if sidebarTab === 'bookmarks'}
							<button type="button" class="reader-secondary-button" onclick={toggleBookmark}><ReaderIcon name="bookmark" size={16} />{currentBookmark ? $_('rti.remove_this_bookmark') : $_('rti.bookmark_here')}</button>
							{#if !bookmarks.length}<p class="reader-panel-hint">{$_('rti.keep_passage')}</p>{/if}
							{#each bookmarks as mark (mark.id)}<div class="reader-saved-item"><button type="button" class="reader-saved-link" onclick={() => jump(mark.anchor)}><span>{mark.label}</span><small>{Math.round(mark.anchor.progress * 100)}{$_('rti.into_doc')}</small></button><button type="button" class="reader-tool" aria-label={$_('rti.remove_bookmark_label', { values: { name: mark.label } })} onclick={() => { if ($readerSelection) removeReaderBookmark($readerSelection.docKey, mark.id); }}><ReaderIcon name="trash" size={15} /></button></div>{/each}
						{:else}
							<label class="reader-field">{$_('rti.note_passage')}<textarea bind:value={noteDraft} maxlength="10000" rows="5" placeholder={$_('keep_notes.placeholder')} onfocus={() => { if (!noteAnchor) noteAnchor = currentAnchor(); }}></textarea></label><button type="button" class="reader-secondary-button" disabled={!noteDraft.trim()} onclick={saveNote}>{$_('rti.save_note')}</button><p class="reader-panel-hint">{$_('rti.notes_hint')}</p>
							{#each notes as note (note.id)}<div class="reader-saved-item"><button type="button" class="reader-saved-link" onclick={() => jump(note.anchor)}><span class="reader-note-text">{note.text}</span><small>{$_('rti.return_passage')} · {Math.round(note.anchor.progress * 100)}%</small></button><button type="button" class="reader-tool" aria-label={$_('rti.delete_note')} onclick={() => { if ($readerSelection) removeReaderNote($readerSelection.docKey, note.id); }}><ReaderIcon name="trash" size={15} /></button></div>{/each}
						{/if}
					</div>
				</aside>
			{/if}
		</div>
		<footer class="reader-footer">
			<div class="reader-pagination"><button type="button" class="reader-tool" aria-label={$_('rti.prev_page')} disabled={atStart} onclick={() => movePage(-1)}><ReaderIcon name="left" size={16} /></button><span>{isImageMode ? $_(isPrinted ? 'rti.page_of' : 'rti.image_of', { values: { current: currentPage, total: totalPages } }) : textLayout === 'paged' ? $_('rti.page_of', { values: { current: currentPage, total: totalPages } }) : $_('rti.continuous')}</span><button type="button" class="reader-tool" aria-label={$_('rti.next_page')} disabled={atEnd} onclick={() => movePage(1)}><ReaderIcon name="right" size={16} /></button></div>
			<div class="reader-position"><input type="range" min="0" max="100" value={progress} aria-label={$_('rti.reading_position')} aria-valuetext={$_('rti.through', { values: { p: progress } })} oninput={(e) => seek(Number(e.currentTarget.value))} /><span>{progress}%</span></div>
			<span class="reader-footer-hint">{atEnd ? $_('rti.end') : isImageMode ? '' : isCodeDocument ? $_('rti.lines_count', { values: { n: (codeBlocks[0]?.lineCount || 0).toLocaleString() } }) : $_('rti.min_left', { values: { n: Math.max(1, Math.ceil(minutes * (1 - progress / 100))) } })}</span>
		</footer>
	{:else}
		<div class="reader-home">
			<div class="reader-home-intro"><span class="reader-eyebrow">{$_('rti.home_eyebrow')}</span><h1>{$_('rti.home_title_1')} {$_('rti.home_title_2')}</h1><p>{$_('rti.home_desc_1')} {$_('rti.home_desc_2')}</p></div>
			<div class="reader-home-actions">
				<button type="button" class="reader-import-option reader-import-primary" onclick={() => fileInput?.click()} disabled={busy}><ReaderIcon name="file" size={28} /><span><strong>{busy ? $_('lore_viewer.opening') : $_('rti.open_file')}</strong><small>{$_('rti.open_file_desc')}</small></span></button>
				<button type="button" class="reader-import-option" onclick={() => openPaste('text')}><ReaderIcon name="paste" size={28} /><span><strong>{$_('rti.paste_text')}</strong><small>{$_('rti.paste_desc')}</small></span></button>
				<button type="button" class="reader-import-option" onclick={() => imageInput?.click()} disabled={busy}><ReaderIcon name="image" size={28} /><span><strong>{$_('rti.open_images')}</strong><small>{$_('rti.open_images_desc')}</small></span></button>
			</div>
			<div class="reader-home-bottom">
				<section class="reader-recent-card"><div class="reader-panel-heading"><h2><ReaderIcon name="clock" />{$_('rti.recent_reads')}</h2><span>{$_('rti.this_session')}</span></div>
					{#if $readerHistory.length}{#each $readerHistory as entry (entry.id)}<button type="button" class="reader-recent-item" use:thing={{ kind: 'document', title: entry.title, actions: () => ({ open: () => openReaderHistoryEntry(entry.id), copyText: entry.contentType === 'images' ? null : entry.content }) }} onclick={() => openReaderHistoryEntry(entry.id)}><ReaderIcon name={entry.contentType === 'images' ? 'image' : entry.format === 'code' ? 'code' : 'file'} size={22} /><span><strong>{entry.title}</strong><small>{entry.contentType === 'images' ? $_('rti.images_count', { values: { n: entry.images?.length || 0 } }) : entry.format === 'code' ? $_('rti.lines_count', { values: { n: countReaderCodeLines(entry.content).toLocaleString() } }) : $_('rti.words', { values: { n: countWords(entry.content).toLocaleString() } })} · {$_('rti.percent_read', { values: { p: Math.round(($readerProgressByDocument[entry.docKey] || 0) * 100) } })}</small></span><ReaderIcon name="right" size={16} /></button>{/each}
					{:else}<p class="reader-panel-hint">{$_('rti.recent_empty')}</p>{/if}
				</section>
				<section class="reader-home-detail"><ReaderIcon name="bookmark" size={24} /><h2>{$_('rti.place_kept')}</h2><p>{$_('rti.place_kept_desc')}</p><p class="reader-panel-hint">{$_('rti.place_kept_local')}</p></section>
			</div>
		</div>
	{/if}

	<input bind:this={fileInput} class="reader-hidden-input" type="file" accept=".epub,.pdf,.txt,.text,.md,.markdown,.html,.htm,.js,.jsx,.mjs,.cjs,.ts,.tsx,.py,.java,.c,.h,.cc,.cpp,.cxx,.hpp,.cs,.go,.rs,.rb,.sh,.bash,.zsh,.json,.css,.xml,.svg,.sql,.yaml,.yml,.toml,.svelte,.vue,.kt,.kts,.swift,.lua,.php,.dart,.r,.gradle,.gitignore" onchange={handleFileChange} />
	<input bind:this={imageInput} class="reader-hidden-input" type="file" accept=".jpg,.jpeg,.png,.gif,.webp,.bmp" multiple onchange={handleImages} />
	{#if importPanelOpen}<ReaderImportSheet bind:importTitle bind:importContent bind:importFormat onClose={closeImport} onSubmit={submitImport} />{/if}
	{#if lightboxIndex !== null && images[lightboxIndex]}
		<dialog bind:this={lightbox} class="reader-lightbox" aria-label={$_('rti.image_viewer')} oncancel={() => { lightboxIndex = null; }} onclick={(e) => { if (e.target === lightbox) lightboxIndex = null; }}>
			<div class="reader-lightbox-image">{#if images[lightboxIndex].draw}{#if lightboxDrawn}<img src={lightboxDrawn} alt={images[lightboxIndex].alt} />{/if}{:else}<img src={shownUrl(images[lightboxIndex].url)} alt={images[lightboxIndex].alt} />{/if}</div>
			<div class="reader-lightbox-toolbar"><button type="button" class="reader-secondary-button" disabled={lightboxIndex === 0} onclick={() => { lightboxIndex = Math.max(0, (lightboxIndex || 0) - 1); }}>{$_('messages.viewer.previous')}</button><span>{lightboxIndex + 1} / {images.length}</span><button type="button" class="reader-secondary-button" disabled={lightboxIndex === images.length - 1} onclick={() => { lightboxIndex = Math.min(images.length - 1, (lightboxIndex || 0) + 1); }}>{$_('login.wizard.next')}</button>{#if !images[lightboxIndex].draw}<ThingDots class="reader-secondary-button" thing={openedThing(imageThing(images[lightboxIndex], lightboxIndex))} />{/if}<button type="button" class="reader-secondary-button" onclick={() => { lightboxIndex = null; }}>{$_('common.close')}</button></div>
		</dialog>
	{/if}
</section>
