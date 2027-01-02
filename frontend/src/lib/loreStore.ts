import { writable, get } from 'svelte/store';
import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { currentChannel, getSocket } from '$lib/socket';
import {
	getLoreRepo,
	listLoreFiles,
	getLoreRepoHistory,
	getLoreBranches,
	getLoreFileHistory,
	getLoreFileDiff,
	checkLoreHealth,
	parseLoreChannelId,
	type LoreRepo,
	type LoreFileInfo,
	type LoreRevision,
	type LoreBranch
} from '$lib/api/lore';

export const loreRepo = writable<LoreRepo | null>(null);
export const loreFiles = writable<LoreFileInfo[]>([]);
export const loreRevisions = writable<LoreRevision[]>([]);
export const loreBranches = writable<LoreBranch[]>([]);
export const loreFileHistory = writable<LoreRevision[]>([]);
export const loreFileDiff = writable<string | null>(null);
export const loreLoading = writable(false);
export const loreError = writable<string | null>(null);
export const loreHealth = writable<string | null>(null);

/** Latest server-pushed lore change (socket event `lore:file-changed`). */
export interface LoreLiveChange {
	path: string;
	action: string;
	etag?: string | null;
	revision?: string;
	authorUserId?: number;
	pendingReview?: boolean;
	reviewBranch?: string | null;
	cursor?: number;
}
export const loreLiveChange = writable<LoreLiveChange | null>(null);

// The next person on this device may not see the project at all.
onAuthSessionCleared((server) => {
	if (server !== getServerUrl()) return;
	for (const store of [loreRepo, loreFileDiff, loreError, loreLiveChange]) store.set(null);
	for (const store of [loreFiles, loreRevisions, loreBranches, loreFileHistory]) store.set([]);
});

/**
 * Subscribe to live lore file changes (W6e). The server emits
 * `lore:file-changed` to the channel room after every wabi-mediated
 * upload/delete/snapshot — including wabi-sync pushes from other machines.
 * Returns an unsubscribe function.
 */
export function subscribeLoreLive(): () => void {
	const s = getSocket();
	if (!s) return () => {};
	const handler = (payload: LoreLiveChange) => {
		if (payload && typeof payload.path === 'string') {
			loreLiveChange.set(payload);
		}
	};
	s.on('lore:file-changed', handler as never);
	return () => {
		s.off('lore:file-changed', handler as never);
	};
}

async function refresh(load: () => Promise<void>) {
	loreLoading.set(true);
	loreError.set(null);
	try {
		await load();
	} catch (err) {
		loreError.set(err instanceof Error ? err.message : 'An error occurred');
	} finally {
		loreLoading.set(false);
	}
}

/** L4: channel ids are hex on the wire (`ch_{:x}`); never decimal-parse. */
function getChannelId(): number | null {
	return parseLoreChannelId(channelContext ?? get(currentChannel));
}

/**
 * Channel context override for hub mounts: when the Code hub shows a repo
 * while a different channel is globally active, the shell binds store loads
 * to the repo's channel via this instead of $currentChannel. Null = follow
 * the current channel (the normal in-channel case).
 */
let channelContext: string | null = null;
export function setLoreChannelContext(channelKey: string | null): void {
	channelContext = channelKey;
}

export async function loadLoreRepo() {
	const token = getAuthToken();
	const channelId = getChannelId();
	if (!token || !channelId) return;
	await refresh(async () => {
		const [repo, files] = await Promise.all([
			getLoreRepo(token, channelId),
			// TEMP-DEBUG: surface list failures in the shell's error banner
			// instead of swallowing them, to diagnose the empty file tree.
			listLoreFiles(token, channelId).catch((e: unknown) => {
				loreError.set(
					`listLoreFiles failed: ${e instanceof Error ? e.message : String(e)}`
				);
				return [] as LoreFileInfo[];
			})
		]);
		loreRepo.set(repo);
		loreFiles.set(files);
	});
}

export async function loadLoreHistory() {
	const token = getAuthToken();
	const channelId = getChannelId();
	if (!token || !channelId) return;
	await refresh(async () => {
		const [revisions, branches] = await Promise.all([
			getLoreRepoHistory(token, channelId),
			getLoreBranches(token, channelId)
		]);
		loreRevisions.set(revisions);
		loreBranches.set(branches);
	});
}

export async function loadLoreFileHistory(filePath: string) {
	const token = getAuthToken();
	const channelId = getChannelId();
	if (!token || !channelId) return;
	await refresh(async () => {
		const history = await getLoreFileHistory(token, channelId, filePath);
		loreFileHistory.set(history);
	});
}

export async function loadLoreFileDiff(filePath: string, from: string, to: string) {
	const token = getAuthToken();
	const channelId = getChannelId();
	if (!token || !channelId) return;
	await refresh(async () => {
		const diff = await getLoreFileDiff(token, channelId, filePath, from, to);
		loreFileDiff.set(diff);
	});
}

export async function loadLoreHealth() {
	const token = getAuthToken();
	if (!token) return;
	try {
		const health = await checkLoreHealth(token);
		loreHealth.set(health.status);
	} catch {
		loreHealth.set('error');
	}
}

export function addLoreFile(file: LoreFileInfo) {
	loreFiles.update((files) => {
		const idx = files.findIndex((f) => f.path === file.path);
		if (idx >= 0) {
			const updated = [...files];
			updated[idx] = file;
			return updated;
		}
		return [...files, file];
	});
}

export function removeLoreFile(filePath: string) {
	loreFiles.update((files) => files.filter((f) => f.path !== filePath));
}

export function clearLoreFileHistory() {
	loreFileHistory.set([]);
	loreFileDiff.set(null);
}

export function resetLoreStore() {
	loreRepo.set(null);
	loreFiles.set([]);
	loreRevisions.set([]);
	loreBranches.set([]);
	loreFileHistory.set([]);
	loreFileDiff.set(null);
	loreLoading.set(false);
	loreError.set(null);
}
