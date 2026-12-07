// No imports: the history shape is shared by the API client and its tests.

export interface LoreRevision {
	hash: string;
	message: string;
	/** Wabi user id of the author; 0 when the server does not know one. */
	authorId: number;
	/** Author name from the repo itself (mirror repos), when there is no Wabi user. */
	authorName?: string;
	timestamp: number;
}

/**
 * The server names the author `authorUserId` for native repos and `author` (a name) for
 * mirror repos; the app reads `authorId`/`authorName`. Map once here so every view agrees.
 */
export function normalizeLoreRevisions(raw: unknown): LoreRevision[] {
	if (!Array.isArray(raw)) return [];
	return raw.map((entry: any) => {
		const id = Number(entry?.authorUserId ?? entry?.authorId ?? 0);
		const name = typeof entry?.author === 'string' && entry.author.trim() ? entry.author.trim() : undefined;
		return {
			...entry,
			hash: String(entry?.hash ?? ''),
			message: String(entry?.message ?? ''),
			authorId: Number.isFinite(id) && id > 0 ? id : 0,
			...(name ? { authorName: name } : {}),
			timestamp: Number(entry?.timestamp) || 0
		} as LoreRevision;
	});
}
