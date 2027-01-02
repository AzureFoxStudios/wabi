export type BackendKind = 'indexeddb';

export interface WabiDB {
	open(options?: WabiDBOptions): Promise<void>;
	close(): Promise<void>;
	registerScope(scope: OfflineScopeDescriptor): void;
	enableScope(scopeId: string, options?: EnableOptions): Promise<void>;
	disableScope(scopeId: string): Promise<void>;
	listScopes(): ScopeStatus[];
	put(scopeId: string, key: string, value: unknown): Promise<void>;
	get(scopeId: string, key: string): Promise<unknown>;
	delete(scopeId: string, key: string): Promise<void>;
	query(scopeId: string, query: Query): Promise<unknown[]>;
	enqueue(action: Omit<QueuedAction, 'id' | 'status' | 'createdAt'>, group?: string): Promise<string>;
	listQueue(filter?: QueueFilter): Promise<QueuedAction[]>;
	markSynced(actionId: string): Promise<void>;
	markFailed(actionId: string, error: string, retryable?: boolean, reason?: string): Promise<void>;
	claimMessage(actionId: string, sentTo?: string, kept?: boolean): Promise<boolean>;
	claimRepeat(actionId: string, seen?: number): Promise<boolean>;
	releaseMessage(actionId: string): Promise<void>;
	claimAnew(actionId: string): Promise<boolean>;
	releaseAnew(actionId: string): Promise<void>;
	isElsewhere(action: QueuedAction, within?: number): boolean;
	diskIsBehind(clientMessageId: string): boolean;
	noteAttempt(payload: MessagePayload, sentTo: string | undefined, kept: boolean, group?: string, live?: boolean): Promise<void>;
	noteSentTo(clientMessageId: string, sentTo: string): Promise<void>;
	signedOut(server: string, realm?: string | null): Promise<void>;
	keepEdit(payload: EditPayload, was: string[] | undefined, attempted: boolean, group?: string, unwritten?: QueuedAction['unwritten']): Promise<void>;
	settleEdit(payload: EditPayload, refused?: { error: string; reason?: string }): Promise<QueuedAction | null>;
	keepDelete(payload: DeletePayload, attempted: boolean): Promise<void>;
	settleDelete(messageId: string): Promise<boolean>;
	takeMessage(channelId: string, clientMessageId: string, options?: { onlyWaiting?: boolean }): Promise<QueuedAction | null>;
	putBack(action: QueuedAction): Promise<void>;
	onChange(listener: QueueChange): () => void;
	retryFailed(): Promise<void>;
	getUsage(): Promise<StorageReport>;
	estimateDownload(scopeId: string, items: string[]): Promise<number>;
	clearScope(scopeId: string): Promise<void>;
}

export interface WabiDBOptions {
	backend?: BackendKind;
}

export interface OfflineScopeDescriptor {
	scopeId: string;
	name: string;
	description?: string;
	backend?: BackendKind;
	blobSupport?: boolean;
	requiredTableNames?: string[];
	estimatedSizeBytes?: number;
	defaultEnabled?: boolean;
	userControl?: 'always' | 'opt-in' | 'off';
}

export interface EnableOptions {
	force?: boolean;
}

export interface ScopeStatus {
	scopeId: string;
	name: string;
	enabled: boolean;
	sizeBytes?: number;
	lastSyncAt?: number;
	userControl: 'always' | 'opt-in' | 'off';
	backend: BackendKind;
}

export interface BlobMeta {
	name: string;
	size: number;
	mimeType: string;
	createdAt?: number;
}

export interface QueuedAction {
	/** The server it was written for. For a guest, who has no realm, nothing else says so. */
	server?: string;
	id: string;
	type: string;
	payload: unknown;
	scopeId: string;
	status: 'pending' | 'synced' | 'failed';
	createdAt: number;
	retriedAt?: number;
	/** When one of the windows began to send it anew, as a new message. */
	anewAt?: number;
	error?: string;
	/** False for revoked/unscoped legacy intent; retry cannot grant new authority. */
	retryable?: boolean;
	/** Local cancellation scope, never proof of server authorization. */
	authority?: { realm: string; membershipRevision?: string };
	/** When it was first sent. */
	attemptedAt?: number;
	/** The server it went to, if that one recognises a message it already has. Without it, it never goes again by itself (`mayGoAgain`). */
	sentTo?: string;
	/** When it last went once more by itself, from whichever tab. */
	again?: number;
	/** When it was sent, the room was known to keep what is written there (`keepsMessages`). Without it, it goes again only into a room that keeps nothing. */
	kept?: boolean;
	/** It stays in the memory of this page: for ever when it was said in a live room, or when its writer wants nothing kept here. Where nobody knows whether the room is one, or this device has no space left, only for as long as it is on its way. */
	unwritten?: 'ever' | 'on its way';
	/** A classified rejection is stronger evidence than a missing reply. */
	deliveryOutcome?: 'rejected' | 'unknown';
	/** Why it was not sent, as a code: whoever reads it gets the words in their language (limitRefusal.ts). */
	reason?: string;
	/** For an edit: what the server may have had when it was written, as it goes over the wire. More than one when earlier edits were not answered yet. */
	was?: string[];
}

/** A message that the server has now, and what it is called there. `realm`: whose it is. */
export interface Accepted {
	realm: string;
	channelId: string;
	clientMessageId: string;
	messageId: string;
	timestamp: number;
}
export type QueueChange = (here: boolean, accepted?: Accepted) => void;

/** What a message in the queue holds: exactly what goes out, sealed where the room is sealed. */
export interface MessagePayload {
	channelId: string;
	clientMessageId: string;
	text: string;
	type: string;
	[field: string]: unknown;
}

/** What an edit in the queue holds: the new words, or the envelope they are sealed in. */
export interface EditPayload {
	channelId: string;
	messageId: string;
	newText: string;
}

/** A message that its writer, or somebody who looks after the room, took away. */
export interface DeletePayload {
	channelId: string;
	messageId: string;
}

export interface QueueFilter {
	scopeId?: string;
	status?: QueuedAction['status'];
	limit?: number;
}

export interface StorageUsage {
	scopeId: string;
	sizeBytes: number;
	itemCount: number;
}

export interface StorageReport {
	scopes: StorageUsage[];
	totalBytes: number;
}

export interface Query {
	index?: string;
	key?: string;
	range?: [string, string];
	limit?: number;
	offset?: number;
}
