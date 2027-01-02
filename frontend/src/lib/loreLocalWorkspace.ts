import { fetchWithTimeout, parseApiJson } from './api/utils';
import type { WatchStatus } from './loreLocalDetection';
import { parseState, planChanges, sameFiles, publishStaged, stageChange, keepLocal, type WorkspaceState, type LocalFile, type RemoteFile, type Change, type Stage, type Published, type Baseline } from './loreLocalChanges';

interface Connection { handle: string; folder: string; identity: string; state: unknown; /** The folder is still linked to this account and project at that address. */ linkedAt?: string }
interface Scan { files: LocalFile[]; ignore: string }
interface Manifest { files: RemoteFile[]; read_only?: boolean; readOnly?: boolean }
export interface LocalSnapshot { changes: Change[]; online: boolean; notice: string; readOnly: boolean; reviewRequired: boolean }
async function native<T>(command: string, args: Record<string, unknown>): Promise<T> {
	const { invoke } = await import('@tauri-apps/api/core');
	return invoke<T>(command, args);
}
export function desktopAvailable(): boolean {
	return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function projectAt(base: string, channel: number, token: string): Promise<{ manifest: Manifest; reviewRequired: boolean }> {
	const url = `${base}/api/addons/lore/repos/${channel}`;
	const headers = { Authorization: `Bearer ${token}` };
	const [manifestResponse, repoResponse] = await Promise.all([
		fetchWithTimeout(`${url}/manifest`, { headers }), fetchWithTimeout(url, { headers })
	]);
	if (!manifestResponse.ok || !repoResponse.ok) {
		throw new Error(`Server comparison failed (HTTP ${!manifestResponse.ok ? manifestResponse.status : repoResponse.status}).`);
	}
	const manifest = await parseApiJson(manifestResponse) as Manifest | null;
	const repo = await parseApiJson(repoResponse) as Record<string, unknown> | null;
	if (!manifest || !Array.isArray(manifest.files) || !repo) throw new Error('This server did not return a valid Lore project.');
	return { manifest, reviewRequired: repo.auto_branch_on_upload === true || repo.autoBranchOnUpload === true };
}

/**
 * A folder that is linked to the same account and project at another address: the server moved, or
 * it has two addresses, or it is another server where the numbers happen to be the same. The app
 * keeps it closed until the person answers.
 */
export interface FolderElsewhere {
	folder: string;
	linkedAt: string;
	known: number;
	same: number;
	verdict: 'same' | 'unknown' | 'other';
	/** Yes, it is the same server: the folder goes on here, with what was changed and ticked. */
	goOn: () => Promise<LocalWorkspace>;
	/** Nothing in the folder changes, and it stays with the other address. */
	leave: () => Promise<void>;
}

/** A connection is bound to one explicitly selected folder and one authenticated context. */
export class LocalWorkspace {
	readonly folder: string;
	state: WorkspaceState;
	snapshot: LocalSnapshot | null = null;
	private lastManifest: Manifest | null = null;
	private reviewRequired = false;
	private lastScan: Scan | null = null;
	private watchSubscription: string | null = null;
	private constructor(private connection: Connection, private base: string, private channel: number, private active: () => boolean) {
		this.folder = connection.folder;
		this.state = parseState(connection.state, connection.identity);
	}
	private static async open(connection: Connection, base: string, channel: number, active: () => boolean, token: () => string): Promise<LocalWorkspace | FolderElsewhere> {
		const address = base.replace(/\/+$/, '');
		const linkedAt = connection.linkedAt;
		if (!linkedAt) return new LocalWorkspace(connection, address, channel, active);
		const leave = () => native<void>('lore_local_forget', { handle: connection.handle });
		try {
			const known = parseState(connection.state, String((connection.state as { identity?: unknown } | null)?.identity));
			const { manifest } = await projectAt(address, channel, token());
			if (!active()) throw new Error('Account or project changed while choosing a folder.');
			return { folder: connection.folder, linkedAt, ...sameFiles(known, manifest.files), leave, goOn: async () => {
				if (!active()) throw new Error('The account, server, or project changed. Reconnect the local folder.');
				return new LocalWorkspace(await native<Connection>('lore_local_adopt', { handle: connection.handle }), address, channel, active);
			} };
		} catch (error) { await leave().catch(() => {}); throw error; }
	}
	static async connect(base: string, channel: number, account: string, active: () => boolean, token: () => string): Promise<LocalWorkspace | FolderElsewhere | null> {
		if (!desktopAvailable()) throw new Error('Local folders require the Wabi desktop app. Browser downloads are unlinked copies.');
		const connection = await native<Connection | null>('lore_local_choose', { serverUrl: base, channelId: channel, accountId: account });
		if (!active()) throw new Error('Account or project changed while choosing a folder.');
		return connection ? LocalWorkspace.open(connection, base, channel, active, token) : null;
	}
	/** The folder this project used last time on this computer, if it still checks out. No dialog. */
	static async restore(base: string, channel: number, account: string, active: () => boolean, token: () => string): Promise<LocalWorkspace | FolderElsewhere | null> {
		if (!desktopAvailable()) return null;
		const connection = await native<Connection | null>('lore_local_restore', { serverUrl: base, channelId: channel, accountId: account });
		if (!active()) throw new Error('Account or project changed while reconnecting the folder.');
		if (!connection?.linkedAt) return connection ? LocalWorkspace.open(connection, base, channel, active, token) : null;
		// Nobody chose this one just now: it is only offered when the server has its files. A server
		// that doesn't answer is said, or people would start a second folder.
		const found = await LocalWorkspace.open(connection, base, channel, active, token);
		if (found instanceof LocalWorkspace || found.verdict === 'same') return found;
		await found.leave();
		return null;
	}
	/** Stop using this folder for the project and forget it. Files in the folder are untouched. */
	async forget(): Promise<void> { await this.stopWatching(); await native('lore_local_forget', this.args()); }
	private assertActive() { if (!this.active()) throw new Error('The account, server, or project changed. Reconnect the local folder.'); }
	private args() { return { handle: this.connection.handle }; }
	async save(): Promise<void> {
		// Persist accepted writes to their ORIGINAL folder even if the view was unmounted meanwhile.
		await native('lore_local_save_state', { ...this.args(), index: this.state });
	}
	async openFile(path: string, reveal: boolean): Promise<'file' | 'folder'> {
		this.assertActive();
		return native<'file' | 'folder'>('lore_local_open_file', { ...this.args(), path, reveal });
	}
	async openFolder(): Promise<void> { this.assertActive(); await native('lore_local_open', this.args()); }
	private async remote(token: string): Promise<Manifest> {
		const { manifest, reviewRequired } = await projectAt(this.base, this.channel, token);
		this.reviewRequired = reviewRequired;
		return manifest;
	}
	async probeChanges(): Promise<WatchStatus> {
		this.assertActive();
		const status = await native<WatchStatus>('lore_local_watch_poll', {
			...this.args(), subscription: this.watchSubscription
		});
		// Retain a late subscription so disposal can release it, even after an account switch.
		this.watchSubscription = status.subscription;
		this.assertActive();
		return status;
	}
	async stopWatching(): Promise<void> {
		const subscription = this.watchSubscription;
		this.watchSubscription = null;
		if (subscription) await native('lore_local_watch_stop', { ...this.args(), subscription });
	}
	/** Observe only. In particular, automatic checks must not reconcile or unstage saved work. */
	async detect(token: string, scanLocal: boolean): Promise<LocalSnapshot> {
		this.assertActive();
		const scan = scanLocal || !this.lastScan
			? await native<Scan>('lore_local_scan', this.args()) : this.lastScan;
		this.assertActive();
		this.lastScan = scan;
		let online = true, notice = '';
		try { this.lastManifest = await this.remote(token); }
		catch (error) {
			if (!this.lastManifest) throw error;
			online = false;
			notice = 'Server check unavailable. Local changes are compared with the last known server state; nothing is applied automatically.';
		}
		this.assertActive();
		const manifest = this.lastManifest!;
		const plan = planChanges(scan.files, manifest.files, this.state, scan.ignore);
		this.snapshot = { changes: plan.changes, online, notice,
			readOnly: manifest.read_only === true || manifest.readOnly === true, reviewRequired: this.reviewRequired };
		return this.snapshot;
	}

	async refresh(token: string, requireOnline = false): Promise<LocalSnapshot> {
		this.assertActive();
		const scan = await native<Scan>('lore_local_scan', this.args());
		this.assertActive();
		this.lastScan = scan;
		let online = true, notice = '';
		try { this.lastManifest = await this.remote(token); }
		catch (error) {
			if (requireOnline || !this.lastManifest) throw error;
			online = false;
			notice = 'Offline or access unavailable: comparing against the last server check. Publishing and pulling require a fresh check.';
		}
		this.assertActive();
		const manifest = this.lastManifest!;
		const plan = planChanges(scan.files, manifest.files, this.state, scan.ignore);
		// A stale/offline remote view must never establish new "synced" baselines.
		if (online) {
			let changed = false;
			for (const [path, baseline] of Object.entries(plan.reconciled)) {
				const old = Object.hasOwn(this.state.baselines, path) ? this.state.baselines[path] : undefined;
				if (!old || old.localHash !== baseline.localHash || old.remoteEtag !== baseline.remoteEtag) {
					this.state.baselines[path] = baseline; changed = true;
				}
				if (Object.hasOwn(this.state.staged, path) && !this.state.staged[path].pendingReview) { delete this.state.staged[path]; changed = true; }
			}
			if (changed) await this.save();
		}
		this.snapshot = { changes: plan.changes, online, notice, readOnly: manifest.read_only === true || manifest.readOnly === true, reviewRequired: this.reviewRequired };
		return this.snapshot;
	}
	async stage(change: Change, checked: boolean): Promise<void> {
		this.assertActive();
		if (checked) this.state.staged[change.path] = stageChange(change);
		else delete this.state.staged[change.path];
		await this.save();
	}
	/** Select or clear several files at once, saved once. */
	async stageMany(changes: Change[], checked: boolean): Promise<void> {
		this.assertActive();
		for (const change of changes) {
			if (checked) this.state.staged[change.path] = stageChange(change);
			else delete this.state.staged[change.path];
		}
		await this.save();
	}
	async unstageAll(): Promise<void> { this.assertActive(); this.state.staged = Object.create(null); await this.save(); }
	async resolveKeepLocal(change: Change): Promise<void> {
		this.assertActive();
		if (!this.snapshot?.online) throw new Error('Reconnect and refresh before resolving a conflict.');
		this.state.staged[change.path] = keepLocal(this.state, change);
		await this.save();
	}
	async publish(token: string, message: string, onProgress?: (done: number, total: number) => void, oneCommit = false) {
		const snapshot = await this.refresh(token, true);
		if (snapshot.readOnly) throw new Error('This is a read-only mirror. Local changes cannot be published here.');
		if (snapshot.reviewRequired) throw new Error('This project requires review. Use the Repository review flow; desktop publishing does not bypass it.');
		const total = Object.keys(this.state.staged).length;
		let done = 0;
		onProgress?.(0, total);
		return publishStaged(this.state, snapshot.changes, message, {
			active: this.active,
			save: () => this.save(),
			commit: oneCommit ? async (summary: string) => { await native('lore_local_commit', { ...this.args(), token, message: summary }); } : undefined,
			publish: async (stage: Stage, summary: string) => {
				const result = await native<Published>('lore_local_publish', {
					...this.args(), path: stage.path, localHash: stage.localHash, remoteEtag: stage.remoteEtag, token, message: summary, stageOnly: oneCommit
				});
				onProgress?.(++done, total);
				return result;
			}
		});
	}
	async pull(token: string, selection: Change[], onProgress?: (done: number, total: number) => void): Promise<number> {
		const snapshot = await this.refresh(token, true);
		for (const selected of selection) {
			const fresh = snapshot.changes.find((c) => c.path === selected.path);
			if (!fresh || fresh.localHash !== selected.localHash || fresh.remoteEtag !== selected.remoteEtag
				|| !['incoming', 'conflict'].includes(fresh.kind)) throw new Error(`${selected.path} changed since confirmation. Review the new comparison.`);
		}
		let count = 0;
		for (const selected of selection) {
			this.assertActive();
			const result = await native<Baseline>('lore_local_pull', {
				...this.args(), path: selected.path, localHash: selected.localHash, remoteEtag: selected.remoteEtag, token
			});
			this.state.baselines[selected.path] = result;
			delete this.state.staged[selected.path];
			await this.save(); count++;
			onProgress?.(count, selection.length);
		}
		return count;
	}
}
