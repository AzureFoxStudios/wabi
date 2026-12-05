/**
 * Pure helpers for the Files workspace's folder browser (no stores, no DOM, no network).
 *
 * The server returns a FLAT list of file paths; folders exist only inside path strings.
 * `buildLoreFileTree` derives the hierarchy once, and these helpers answer the questions the
 * browser asks of it: what is in this folder, where is "up", what do the breadcrumbs say,
 * which glyph does this row get, and which files match a search.
 */
import { buildLoreFileTree, type FileTreeNode } from './lore/fileTree';
import { classifyPreviewKind } from './filesWorkspaceSession';
import type { IconName } from './components/ui/icons';

/** A search lists at most this many rows; the rest is reported as a count, never silently dropped. */
export const SEARCH_RESULT_LIMIT = 300;

export interface BrowseFile {
	path: string;
	size: number;
}

export interface Crumb {
	name: string;
	/** Folder path this crumb opens ('' is never a crumb: the root is the space itself). */
	path: string;
}

/** Re-exported so the component builds the tree through the same door as the helpers. */
export function buildTree(files: readonly BrowseFile[]): FileTreeNode[] {
	return buildLoreFileTree(files);
}

/** 'a/b/c.txt' → 'a/b'; a root-level path → ''. */
export function parentFolder(path: string): string {
	const slash = path.lastIndexOf('/');
	return slash === -1 ? '' : path.slice(0, slash);
}

/** The direct children of `folder` ('' is the root), or null when that folder does not exist. */
export function folderNodes(tree: FileTreeNode[], folder: string): FileTreeNode[] | null {
	if (!folder) return tree;
	let level = tree;
	let walked = '';
	for (const part of folder.split('/')) {
		walked = walked ? `${walked}/${part}` : part;
		const next = level.find((node) => node.isFolder && node.path === walked);
		if (!next) return null;
		level = next.children;
	}
	return level;
}

/**
 * The deepest ancestor of `folder` (itself first) that still exists. A reload can remove the
 * folder you are standing in; the browser then falls back instead of showing a dead path.
 */
export function nearestFolder(tree: FileTreeNode[], folder: string): string {
	let candidate = folder;
	while (candidate && folderNodes(tree, candidate) === null) candidate = parentFolder(candidate);
	return candidate;
}

/** Breadcrumbs below the root: 'a/b' → [a, a/b]. The root is drawn by the caller as the space name. */
export function crumbs(folder: string): Crumb[] {
	if (!folder) return [];
	const out: Crumb[] = [];
	let walked = '';
	for (const part of folder.split('/')) {
		walked = walked ? `${walked}/${part}` : part;
		out.push({ name: part, path: walked });
	}
	return out;
}

/**
 * Keep the last `keep` crumbs and fold the rest into one "…" that opens `gapTarget` (the folder
 * just above the first visible crumb; '' is the root). With nothing folded, `gapTarget` is null.
 */
export function collapseCrumbs(list: Crumb[], keep = 2): { gapTarget: string | null; tail: Crumb[] } {
	if (list.length <= keep) return { gapTarget: null, tail: list };
	const firstVisible = list.length - keep;
	return { gapTarget: list[firstVisible - 1].path, tail: list.slice(firstVisible) };
}

/** The glyph a row gets, from the same classification the preview uses (one idea of "image" and "text"). */
export function fileGlyph(path: string, isFolder = false): Extract<IconName, 'folder' | 'image' | 'code' | 'file'> {
	if (isFolder) return 'folder';
	const kind = classifyPreviewKind(path);
	if (kind === 'image') return 'image';
	if (kind === 'text') return 'code';
	return 'file';
}

export interface SearchOutcome<T extends BrowseFile> {
	items: T[];
	/** Matches before the limit, so the UI can say "showing 300 of 812". */
	total: number;
}

/**
 * Case-insensitive search of one space's file list. Every whitespace-separated word must appear
 * somewhere in the path, so "docs readme" finds docs/design/README.md. Folders match through the
 * files inside them. An empty query matches nothing (the browser shows the folder instead).
 */
export function searchFiles<T extends BrowseFile>(files: readonly T[], query: string, limit = SEARCH_RESULT_LIMIT): SearchOutcome<T> {
	const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return { items: [], total: 0 };
	const matches = files.filter((file) => {
		const haystack = file.path.toLocaleLowerCase();
		return words.every((word) => haystack.includes(word));
	});
	matches.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
	return { items: matches.slice(0, Math.max(0, limit)), total: matches.length };
}

/** 'docs/design/CONTRACT.md' → { name: 'CONTRACT.md', dir: 'docs/design' }. */
export function splitPath(path: string): { name: string; dir: string } {
	const dir = parentFolder(path);
	return { name: dir ? path.slice(dir.length + 1) : path, dir };
}
