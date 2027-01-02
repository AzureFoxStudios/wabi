import type { DeletePayload, EditPayload, MessagePayload, WabiDB, WabiDBOptions, OfflineScopeDescriptor, ScopeStatus, QueueChange, QueuedAction, QueueFilter, StorageReport, Query } from '../types';

export class SQLiteBackend implements WabiDB {
	async open(_options?: WabiDBOptions): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	close(): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	registerScope(_descriptor: OfflineScopeDescriptor): void {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	enableScope(_scopeId: string, _options?: { force?: boolean }): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	disableScope(_scopeId: string): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	listScopes(): ScopeStatus[] {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	put(_scopeId: string, _key: string, _value: unknown): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	get(_scopeId: string, _key: string): Promise<unknown> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	delete(_scopeId: string, _key: string): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	query(_scopeId: string, _query: Query): Promise<unknown[]> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	enqueue(_action: Omit<QueuedAction, 'id' | 'status' | 'createdAt'>): Promise<string> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	listQueue(_filter?: QueueFilter): Promise<QueuedAction[]> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	markSynced(_actionId: string): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	markFailed(_actionId: string, _error: string, _retryable?: boolean, _reason?: string): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	claimMessage(_actionId: string, _sentTo?: string, _kept?: boolean): Promise<boolean> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	claimRepeat(_actionId: string, _seen?: number): Promise<boolean> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	releaseMessage(_actionId: string): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	claimAnew(_actionId: string): Promise<boolean> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	releaseAnew(_actionId: string): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	isElsewhere(_action: QueuedAction): boolean {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	diskIsBehind(_clientMessageId: string): boolean {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	noteAttempt(_payload: MessagePayload, _sentTo: string | undefined, _kept: boolean): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	noteSentTo(_clientMessageId: string, _sentTo: string): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	signedOut(_server: string, _realm?: string | null): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	keepEdit(_payload: EditPayload, _was: string[] | undefined, _attempted: boolean): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	settleEdit(_payload: EditPayload, _refused?: { error: string; reason?: string }): Promise<QueuedAction | null> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	keepDelete(_payload: DeletePayload, _attempted: boolean): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	settleDelete(_messageId: string): Promise<boolean> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	takeMessage(_channelId: string, _clientMessageId: string, _options?: { onlyWaiting?: boolean }): Promise<QueuedAction | null> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	putBack(_action: QueuedAction): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	onChange(_listener: QueueChange): () => void {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	retryFailed(): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	getUsage(): Promise<StorageReport> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	estimateDownload(_scopeId: string, _items: string[]): Promise<number> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}

	clearScope(_scopeId: string): Promise<void> {
		throw new Error('SQLite backend is not yet implemented in v1');
	}
}
