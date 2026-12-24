/**
 * Admin › Storage counts every upload, but does not list a file kept in a private chat the admin is
 * not in. This says which text belongs under an empty or shortened list, so that the totals above it
 * never look wrong.
 */
export type StorageListNote = {
	/**
	 * - `hidden_only`: files exist, and all of them are in such private chats;
	 * - `no_match`: the search or the type filter leaves nothing;
	 * - `empty`: there are no uploads;
	 * - `none`: rows are shown.
	 */
	key: 'none' | 'hidden_only' | 'no_match' | 'empty';
	/** Files counted but not listed. Always 0 for the owner, who is shown every file. */
	count: number;
};

export function storageListNote(input: {
	isOwner: boolean;
	/** `hiddenPrivateFiles` from the server; an older server sends none. */
	hiddenPrivateFiles: unknown;
	/** Rows received, and rows left after search and type. */
	listed: number;
	visible: number;
	query: string;
	kind: string;
}): StorageListNote {
	const hidden = input.hiddenPrivateFiles;
	const count = !input.isOwner && typeof hidden === 'number' && Number.isInteger(hidden) && hidden > 0 ? hidden : 0;
	const filtering = input.query.trim() !== '' || input.kind !== 'all';
	if (filtering) return { key: input.visible === 0 ? 'no_match' : 'none', count };
	if (input.listed === 0) return { key: count > 0 ? 'hidden_only' : 'empty', count };
	return { key: 'none', count };
}
