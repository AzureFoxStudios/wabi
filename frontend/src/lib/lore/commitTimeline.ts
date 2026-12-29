export interface TimelineCommit { hash: string; message: string; authorId?: number; authorName?: string; timestamp: number }
export interface TimelineEntry extends TimelineCommit { count: number; /** Every revision in this row, newest first. */ hashes: string[] }

/** Newest first, folding a run of the same person's same summary (one publish saved file by file) into one row. */
export function foldCommits(newest: TimelineCommit[], limit = 5): TimelineEntry[] {
	const rows: Array<TimelineEntry & { oldest: number }> = [];
	for (const commit of newest) {
		const last = rows.at(-1);
		if (last && last.message === commit.message && last.authorId === commit.authorId && Math.abs(last.oldest - commit.timestamp) <= 5 * 60_000) {
			last.count++;
			last.hashes.push(commit.hash);
			last.oldest = commit.timestamp;
		} else {
			if (rows.length === limit) break;
			rows.push({ ...commit, count: 1, hashes: [commit.hash], oldest: commit.timestamp });
		}
	}
	return rows.map(({ oldest: _oldest, ...row }) => row);
}
