/**
 * What counts as a match in a list of file paths: one rule for a single space, for all spaces and
 * for the inside of an archive. No imports, so any of them can use it.
 */

/** A search lists at most this many rows; the rest is reported as a count, never silently dropped. */
export const SEARCH_RESULT_LIMIT = 300;

export interface BrowseFile {
	path: string;
	size: number;
}

export interface SearchOutcome<T extends BrowseFile> {
	items: T[];
	/** Matches before the limit, so the UI can say "showing 300 of 812". */
	total: number;
}

/**
 * Every whitespace-separated word must appear somewhere in the path, whatever its case, so
 * "docs readme" finds docs/design/README.md. Null when nothing is asked for.
 */
export function pathMatcher(query: string): ((path: string) => boolean) | null {
	const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
	if (!words.length) return null;
	return (path) => {
		const haystack = path.toLocaleLowerCase();
		return words.every((word) => haystack.includes(word));
	};
}

/** A list of matches belongs to the text it was searched for. Another one in the field is only looked for on Enter. */
export function listIsAbout(typed: string, searched: string): boolean {
	return searched !== '' && typed.trim() === searched;
}

/**
 * Searches one space's file list. Folders match through the files inside them. An empty query
 * matches nothing (the browser shows the folder instead).
 */
export function searchFiles<T extends BrowseFile>(files: readonly T[], query: string, limit = SEARCH_RESULT_LIMIT): SearchOutcome<T> {
	const matches = pathMatcher(query);
	if (!matches) return { items: [], total: 0 };
	const found = files.filter((file) => matches(file.path));
	found.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
	return { items: found.slice(0, Math.max(0, limit)), total: found.length };
}
