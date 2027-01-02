import { browser } from '$app/environment';
import { get, writable } from 'svelte/store';
import { mobileTabQueue } from '$lib/mobileTabQueue';
import { onAuthSessionCleared } from '$lib/authSession';
import { insideRoom } from '$lib/historyRuns';
import type { KeepReason } from '$lib/privacy/contentEgress';
import { getServerUrl } from '$lib/serverUrl';
import { inferReaderCodeLanguage, isReaderCodeFile } from '$lib/readerCode';
import { BookError } from '$lib/readerEpub';

export const READER_ADDON_ID = 'reader';

const READER_PREFS_STORAGE_KEY = 'wabi:reader:prefs:v1';
const READER_PROGRESS_STORAGE_KEY = 'wabi:reader:progress:v1';
const MAX_READER_HISTORY = 10;

/*
 * Reader Types
 *
 * These types mirror wabi-core Rust definitions for the web client.
 * Future: Import from @wabi/core when wabi-core is published and
 * TypeScript bindings are generated. Keep in sync with:
 *   - crates/wabi-core/src/reader.rs (future)
 *
 * Types that should eventually live in wabi-core:
 * - ReaderDocumentFormat, ReaderDocumentSource, ReaderTheme
 * - ReaderFontFamily, ReaderContentWidth, ReaderContentType
 * - ImageFitMode, ReadingDirection, ImagePage
 * - ReaderDocumentSelection, ReaderPreferences
 */

export type ReaderDocumentFormat = 'markdown' | 'html' | 'text' | 'code';
export type ReaderDocumentSource = 'local-temp' | 'pasted' | 'generated' | 'chat' | 'notes' | 'document';
export type ReaderTheme = 'auto' | 'paper' | 'sepia' | 'night';
/** For a post out of a chat; `wabi` is the colours of the room it was written in. */
export type ReaderPostTheme = 'wabi' | 'paper' | 'sepia' | 'night';
export type ReaderFontFamily = 'serif' | 'sans';
export type ReaderContentWidth = 'narrow' | 'medium' | 'wide';
export type ReaderContentType = 'text' | 'images';
export type ImageFitMode = 'width' | 'height' | 'original';
export type ReadingDirection = 'ltr' | 'rtl' | 'horizontal';

export interface ImagePage {
	url: string;
	alt: string;
	width?: number;
	height?: number;
	/** SHA-256 of imported image bytes; stable across temporary object URLs. */
	digest?: string;
	/** Makes the picture when it is wanted, such as a page of a PDF; `url` is only its name then. */
	draw?: (signal: AbortSignal) => Promise<string>;
}

/** Who wrote a post, when and where. Its pictures are in `images` of the selection. */
export interface ReaderPost {
	author: string;
	at: number;
	roomId: string;
	room: string;
	messageId: string;
	/** Why this message is kept on the device, when it is (privacy/contentEgress.ts). */
	kept?: KeepReason;
	pictures: { name: string; url: string; shown: string; alt: string; width?: number; height?: number }[];
}

/** The room a text came from, and why it may not go to one the server can read. */
export interface ReaderKept {
	reason: KeepReason;
	roomId: string;
}

export interface ReaderDocumentSelection {
	id: string;
	docKey: string;
	title: string;
	content: string;
	format: ReaderDocumentFormat;
	updatedAt: number;
	source: ReaderDocumentSource;
	contentType: ReaderContentType;
	language?: string;
	images?: ImagePage[];
	/** Stable native Wabi document identity, when this selection is document-backed. */
	documentId?: string;
	/** Stable identity of the source entity (message/note/etc.) for local working copies. */
	sourceDocKey?: string;
	/** false: opened from content kept on the device; media from other hosts render as links. */
	remoteMedia?: boolean;
	/** A message, shown as a post (posts/postHtml.ts). */
	post?: ReaderPost;
	/** A document that was made from a kept message is as private as the message. */
	kept?: ReaderKept;
}

export interface ReaderStableDocumentInput {
	documentId: string;
	title: string;
	content: string;
	format: ReaderDocumentFormat;
	language?: string;
	sourceDocKey?: string;
	kept?: ReaderKept | null;
}

export interface ReaderPreferences {
	theme: ReaderTheme;
	fontFamily: ReaderFontFamily;
	fontSize: number;
	lineHeight: number;
	contentWidth: ReaderContentWidth;
	contentType: ReaderContentType;
	imageFit: ImageFitMode;
	readingDirection: ReadingDirection;
	postTheme: ReaderPostTheme;
	postFont: ReaderFontFamily;
}

function makeReaderId(): string {
	return `reader-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function readJson<T>(key: string, fallback: T): T {
	if (!browser) return fallback;
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return fallback;
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function writeJson<T>(key: string, value: T): void {
	if (!browser) return;
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// Best effort only.
	}
}

function normalizeTheme(value: string | undefined): ReaderTheme {
	return value === 'paper' || value === 'sepia' || value === 'night' ? value : 'auto';
}

function normalizePostTheme(value: string | undefined): ReaderPostTheme {
	return value === 'paper' || value === 'sepia' || value === 'night' ? value : 'wabi';
}

function normalizeFontFamily(value: string | undefined): ReaderFontFamily {
	return value === 'sans' ? 'sans' : 'serif';
}

function normalizeContentWidth(value: string | undefined): ReaderContentWidth {
	return value === 'narrow' || value === 'wide' ? value : 'medium';
}

function normalizeContentType(value: string | undefined): ReaderContentType {
	return value === 'images' ? 'images' : 'text';
}

function normalizeImageFit(value: string | undefined): ImageFitMode {
	if (value === 'height' || value === 'original') return value;
	return 'width';
}

function normalizeReadingDirection(value: string | undefined): ReadingDirection {
	if (value === 'rtl') return 'rtl';
	if (value === 'horizontal') return 'horizontal';
	return 'ltr';
}

function normalizePreferences(input: Partial<ReaderPreferences> | null | undefined): ReaderPreferences {
	return {
		theme: normalizeTheme(input?.theme),
		fontFamily: normalizeFontFamily(input?.fontFamily),
		fontSize: clamp(Number(input?.fontSize) || 18, 14, 28),
		lineHeight: clamp(Number(input?.lineHeight) || 1.7, 1.35, 2.3),
		contentWidth: normalizeContentWidth(input?.contentWidth),
		contentType: normalizeContentType(input?.contentType),
		imageFit: normalizeImageFit(input?.imageFit),
		readingDirection: normalizeReadingDirection(input?.readingDirection),
		postTheme: normalizePostTheme(input?.postTheme),
		postFont: input?.postFont === 'serif' ? 'serif' : 'sans'
	};
}

function hashString(value: string): string {
	let hash = 2166136261;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(36);
}

function computeDocumentKey(
	title: string,
	content: string,
	format: ReaderDocumentFormat,
	language = ''
): string {
	// Preserve the pre-code Reader key shape for existing Markdown/HTML/text/image
	// documents so saved progress, bookmarks, and notes survive the upgrade.
	const legacySeed = `${format}:${title.trim().toLowerCase()}:${content.length}:${content.slice(0, 256)}`;
	const seed = language ? `${format}:${language}:${title.trim().toLowerCase()}:${content.length}:${content.slice(0, 256)}` : legacySeed;
	return `rdoc-${hashString(seed)}`;
}

export function readerSourceDocumentKey(
	source: ReaderDocumentSource,
	sourceId: string | null | undefined,
	fallbackDocKey: string
): string {
	const stableId = String(sourceId || '').trim();
	return stableId ? `${source}:${stableId}` : fallbackDocKey;
}

function inferReaderFormat(fileName: string): ReaderDocumentFormat {
	const normalized = fileName.toLowerCase();
	if (normalized.endsWith('.md') || normalized.endsWith('.markdown')) return 'markdown';
	if (normalized.endsWith('.html') || normalized.endsWith('.htm')) return 'html';
	if (isReaderCodeFile(fileName)) return 'code';
	return 'text';
}

const readerSelection = writable<ReaderDocumentSelection | null>(null);
const readerHistory = writable<ReaderDocumentSelection[]>([]);
// What somebody read is not for the next person on this device.
onAuthSessionCleared((server) => {
	if (server !== getServerUrl()) return;
	readerSelection.set(null);
	readerHistory.set([]);
	void import('$lib/readerPdf').then(({ closePdf }) => closePdf()).catch(() => {});
});
const readerPreferences = writable<ReaderPreferences>(
	normalizePreferences(readJson<Partial<ReaderPreferences> | null>(READER_PREFS_STORAGE_KEY, null))
);
const readerProgressByDocument = writable<Record<string, number>>(
	readJson<Record<string, number>>(READER_PROGRESS_STORAGE_KEY, {})
);

readerPreferences.subscribe((value) => {
	writeJson(READER_PREFS_STORAGE_KEY, value);
});

readerProgressByDocument.subscribe((value) => {
	writeJson(READER_PROGRESS_STORAGE_KEY, value);
});

function pushReaderHistory(entry: ReaderDocumentSelection): void {
	readerHistory.update((entries) => {
		const filtered = entries.filter((item) => item.docKey !== entry.docKey);
		return [entry, ...filtered].slice(0, MAX_READER_HISTORY);
	});
}

function openReaderSelection(next: ReaderDocumentSelection): void {
	readerSelection.set(next);
	// Said in a live room: closing it here is the end of it.
	if (!next.post || !insideRoom(next.post.roomId)) pushReaderHistory(next);
	mobileTabQueue.openAddonTab(READER_ADDON_ID);
}

export function openReaderSurface(): void {
	mobileTabQueue.openAddonTab(READER_ADDON_ID);
}

export function clearReaderSelection(): void {
	readerSelection.set(null);
}

/** What was said in a live room is not read on once the visit is over. */
export function closeReaderPost(roomId: string): void {
	if (get(readerSelection)?.post?.roomId === roomId) readerSelection.set(null);
}

export function openReaderDocument(
	title: string,
	content: string,
	format: ReaderDocumentFormat = 'markdown',
	source: ReaderDocumentSource = 'generated',
	language?: string,
	sourceId?: string,
	options: { remoteMedia?: boolean } = {}
): void {
	const normalizedTitle = title.trim() || 'Untitled Document';
	const normalizedContent = content.replace(/\r\n/g, '\n');
	const resolvedLanguage = format === 'code' ? (language || inferReaderCodeLanguage(normalizedTitle)) : language;
	const docKey = computeDocumentKey(normalizedTitle, normalizedContent, format, resolvedLanguage);
	const entry: ReaderDocumentSelection = {
		id: makeReaderId(),
		docKey,
		sourceDocKey: readerSourceDocumentKey(source, sourceId, docKey),
		title: normalizedTitle,
		content: normalizedContent,
		format,
		updatedAt: Date.now(),
		source,
		contentType: 'text',
		...(resolvedLanguage ? { language: resolvedLanguage } : {}),
		...(options.remoteMedia === false ? { remoteMedia: false } : {})
	};
	openReaderSelection(entry);
}

export function openReaderPost(input: { title: string; keyTitle: string; content: string; messageId: string; remoteMedia: boolean; post: ReaderPost }): void {
	const content = input.content.replace(/\r\n/g, '\n');
	const docKey = computeDocumentKey(input.keyTitle, content, 'markdown');
	openReaderSelection({
		id: makeReaderId(),
		docKey,
		sourceDocKey: readerSourceDocumentKey('chat', input.messageId, docKey),
		title: input.title,
		content,
		format: 'markdown',
		updatedAt: Date.now(),
		source: 'chat',
		contentType: 'text',
		images: input.post.pictures.map(({ url, alt, width, height }) => ({ url, alt, width, height })),
		post: input.post,
		...(input.remoteMedia ? {} : { remoteMedia: false })
	});
}

export function openReaderStableDocument(input: ReaderStableDocumentInput): void {
	const documentId = input.documentId.trim();
	if (!documentId) return;
	const title = input.title.trim() || 'Untitled Document';
	const content = input.content.replace(/\r\n/g, '\n');
	const language = input.format === 'code'
		? (input.language || inferReaderCodeLanguage(title))
		: input.language;
	openReaderSelection({
		id: makeReaderId(),
		docKey: `wdoc-${documentId}`,
		documentId,
		sourceDocKey: input.sourceDocKey,
		title,
		content,
		format: input.format,
		updatedAt: Date.now(),
		source: 'document',
		contentType: 'text',
		...(language ? { language } : {}),
		...(input.kept ? { kept: input.kept } : {}),
		// Without a room it is only a guess (documentKept), and a guess takes nobody's pictures away.
		...(input.kept?.roomId ? { remoteMedia: false } : {})
	});
}

/**
 * Update the currently open Reader selection without recomputing its docKey.
 * Editable documents therefore keep one stable identity while their title and
 * content change, and Reader's existing progress/annotation state stays attached.
 */
export function updateReaderSelectionDocument(patch: { title?: string; content?: string }): void {
	let nextSelection: ReaderDocumentSelection | null = null;
	readerSelection.update((current) => {
		if (!current || current.contentType === 'images') return current;
		const title = patch.title ?? current.title;
		const content = patch.content !== undefined ? patch.content.replace(/\r\n/g, '\n') : current.content;
		if (title === current.title && content === current.content) return current;
		nextSelection = { ...current, title, content, updatedAt: Date.now() };
		return nextSelection;
	});
	if (nextSelection) pushReaderHistory(nextSelection);
}

const MAX_BOOK_BYTES = 300 * 1024 * 1024;

/** Opens an EPUB as text and a PDF page by page, as printed. Gives the number of pictures left out. */
export async function openReaderBook(file: Blob, name: string, pageName: (page: number) => string): Promise<number> {
	if (file.size > MAX_BOOK_BYTES) throw new BookError('too_large');
	const plainName = name.replace(/\.(epub|pdf)$/i, '');
	if (/\.pdf$/i.test(name)) {
		const { readPdf } = await import('$lib/readerPdf');
		const book = await readPdf(file, pageName);
		openReaderImageDocument(book.title || plainName, book.pages);
		return 0;
	}
	const { readEpub } = await import('$lib/readerEpub');
	const book = await readEpub(file);
	openReaderDocument([book.title || plainName, book.author].filter(Boolean).join(' · '), book.html, 'html', 'local-temp', undefined, undefined, { remoteMedia: false });
	return book.missingPictures;
}

export async function openTemporaryReaderFile(file: File): Promise<void> {
	const content = await file.text();
	const format = inferReaderFormat(file.name);
	openReaderDocument(
		file.name || 'Imported Document',
		content,
		format,
		'local-temp',
		format === 'code' ? inferReaderCodeLanguage(file.name) : undefined
	);
}

export function openReaderImageDocument(
	title: string,
	images: ImagePage[],
	source: ReaderDocumentSource = 'local-temp'
): void {
	const normalizedTitle = title.trim() || 'Untitled Gallery';
	const content = `Gallery: ${images.length} images`;
	const entry: ReaderDocumentSelection = {
		id: makeReaderId(),
		docKey: images.every(image => image.digest) ? `rimg-${hashImportedImageBytes(new TextEncoder().encode(images.map(image => image.digest).join(':')))}` : computeDocumentKey(normalizedTitle, images.map(image => image.url).join(':'), 'text'),
		title: normalizedTitle,
		content,
		format: 'text',
		updatedAt: Date.now(),
		source,
		contentType: 'images',
		images
	};
	openReaderSelection(entry);
}

/** Stable fallback for non-secure self-hosted origins without WebCrypto. */
function hashImportedImageBytes(bytes: Uint8Array): string {
	let first = 0x811c9dc5, second = 0x9e3779b9;
	for (const byte of bytes) {
		first = Math.imul(first ^ byte, 0x01000193);
		second = Math.imul(second ^ byte, 0x85ebca6b);
	}
	return `fast64-${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}-${bytes.length}`;
}

export async function openReaderImagesFromFiles(title: string, files: FileList): Promise<void> {
	const images: ImagePage[] = [];
	const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'];

	for (let i = 0; i < files.length; i++) {
		const file = files[i];
		const ext = file.name.toLowerCase().slice(file.name.lastIndexOf('.'));
		if (imageExtensions.includes(ext)) {
			const bytes = await file.arrayBuffer();
			const digest = typeof crypto !== 'undefined' && crypto.subtle
				? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('')
				: hashImportedImageBytes(new Uint8Array(bytes));
			const url = URL.createObjectURL(file);
			images.push({
				digest,
				url,
				alt: file.name,
				width: undefined,
				height: undefined
			});
		}
	}

	if (images.length > 0) {
		updateReaderPreferences({ readingDirection: 'horizontal' });
		openReaderImageDocument(title || 'Image Gallery', images, 'local-temp');
	}
	return;
}

export function openReaderHistoryEntry(entryId: string): void {
	if (!entryId) return;
	let next: ReaderDocumentSelection | null = null;
	readerHistory.update((entries) => {
		const found = entries.find((entry) => entry.id === entryId) || null;
		if (!found) return entries;
		next = { ...found, updatedAt: Date.now() };
		const remaining = entries.filter((entry) => entry.id !== found.id);
		return next ? [next, ...remaining] : entries;
	});
	if (next) {
		readerSelection.set(next);
		mobileTabQueue.openAddonTab(READER_ADDON_ID);
	}
}

export function updateReaderPreferences(next: Partial<ReaderPreferences>): void {
	readerPreferences.update((current) => normalizePreferences({ ...current, ...next }));
}

export function setReaderDocumentProgress(docKey: string, progress: number): void {
	if (!docKey) return;
	const normalized = clamp(Number(progress) || 0, 0, 1);
	readerProgressByDocument.update((current) => {
		if (Math.abs((current[docKey] ?? 0) - normalized) < 0.0025) return current;
		return {
			...current,
			[docKey]: normalized
		};
	});
}

export {
	readerHistory,
	readerPreferences,
	readerProgressByDocument,
	readerSelection
};
