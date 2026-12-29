/** What changed in a project since somebody last looked, in one row for each publish. */
import type { LoreRevision } from './revisions';
import { foldCommits } from './commitTimeline';
import { newestFirst, revisionTime } from './workspacePresentation';

export interface ChangedFile { path: string; action: string; hash: string }
/** One publish. The server makes a revision for every file in it. */
export interface ChangeRow extends LoreRevision { hashes: string[]; files: ChangedFile[]; fresh: boolean }
interface FeedEntry { path: string; action: string; revision?: string }

/** The files of each revision. Snapshots and imports are not recorded file by file, so they have none. */
export function filesByRevision(feed: readonly FeedEntry[]): Map<string, ChangedFile[]> {
	const map = new Map<string, ChangedFile[]>();
	for (const entry of feed) {
		if (!entry.revision || !entry.path || entry.action === 'snapshot' || entry.path.startsWith('*')) continue;
		const list = map.get(entry.revision) ?? [];
		if (!list.some((item) => item.path === entry.path)) list.push({ path: entry.path, action: entry.action, hash: entry.revision });
		map.set(entry.revision, list);
	}
	return map;
}

/** Newest first. `seen` is when this person last looked, null when never; their own changes are never news to them. */
export function changeRows(revisions: readonly LoreRevision[], feed: readonly FeedEntry[], seen: number | null, me: number): ChangeRow[] {
	const files = filesByRevision(feed);
	const inMillis = newestFirst(revisions).map((revision) => ({ ...revision, timestamp: revisionTime(revision.timestamp) ?? 0 }));
	return foldCommits(inMillis, Infinity).map(({ count: _count, ...row }) => {
		const touched = new Map<string, ChangedFile>();
		// Newest first: a file published twice in one go counts once, as it is now.
		for (const file of row.hashes.flatMap((hash) => files.get(hash) ?? [])) if (!touched.has(file.path)) touched.set(file.path, file);
		return { ...row, authorId: row.authorId ?? 0, files: [...touched.values()], fresh: seen !== null && row.timestamp > seen && row.authorId !== me };
	});
}

export function newestTime(revisions: readonly LoreRevision[]): number {
	return revisions.reduce((newest, revision) => Math.max(newest, revisionTime(revision.timestamp) ?? 0), 0);
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;
const seenKey = (serverUrl: string, accountId: string, channel: string) => `wabi_lore_seen:${serverUrl.replace(/\/+$/, '')}:${accountId}:${channel}`;
function deviceStore(): Store | null {
	try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** When this person last looked at this project on this device. */
export function readSeen(serverUrl: string, accountId: string, channel: string, store = deviceStore()): number | null {
	try { const kept = Number(store?.getItem(seenKey(serverUrl, accountId, channel)) ?? NaN); return Number.isFinite(kept) ? kept : null; } catch { return null; }
}
export function writeSeen(serverUrl: string, accountId: string, channel: string, at: number, store = deviceStore()): void {
	try { store?.setItem(seenKey(serverUrl, accountId, channel), String(at)); } catch { /* Then everything counts as seen. */ }
}
