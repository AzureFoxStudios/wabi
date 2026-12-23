import { get } from 'svelte/store';
import {
	channelHasMoreHistory,
	channelHistoryLoading,
	channelAvailableArchives,
	channelLoadedArchives,
	channelLoadingOlder
} from '$lib/socket';
import { roomOf } from '$lib/historyRuns';

export { parseSearchQuery, filterMessages } from './searchFilter';

export type HistoryFlags = {
	hasMoreServer: boolean;
	serverLoading: boolean;
	hasMoreArchive: boolean;
	archiveLoading: boolean;
};

/** `key` is the view that searches (historyRuns.ts); archives belong to its room. */
export function getChannelHistoryFlags(key: string): HistoryFlags {
	const channelId = roomOf(key);
	const available = get(channelAvailableArchives)[channelId] || [];
	const loaded = get(channelLoadedArchives)[channelId] || new Set<string>();
	return {
		hasMoreServer: get(channelHasMoreHistory)[key] ?? false,
		serverLoading: get(channelHistoryLoading)[key] || false,
		hasMoreArchive: available.length > loaded.size,
		archiveLoading: get(channelLoadingOlder)[channelId] || false
	};
}

export async function waitForHistoryIdle(key: string, timeoutMs = 12_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const { serverLoading, archiveLoading } = getChannelHistoryFlags(key);
		if (!serverLoading && !archiveLoading) return;
		await new Promise((resolve) => setTimeout(resolve, 120));
	}
}
