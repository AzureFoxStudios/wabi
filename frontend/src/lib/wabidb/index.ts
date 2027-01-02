import type { DeletePayload, EditPayload, MessagePayload, WabiDB, WabiDBOptions, OfflineScopeDescriptor, ScopeStatus, QueueChange, QueuedAction, QueueFilter, StorageReport, Query } from './types';
import { initScopeRegistry, registerScope, enableScope, disableScope, listScopes } from './scopes/registry';
import { QueueManager } from './queue/manager';
import type { MessageSettlement } from '$lib/messageDelivery';

let instance: WabiDBImpl | null = null;
/** Messages that wait here and that another part of this same page is about to send (firstRoom/outbox.ts): the drain leaves them alone. */
export const sentFromElsewhere = new Set<string>();

class WabiDBImpl implements WabiDB {
	private queue: QueueManager;
	private opened = false;

	constructor() {
		this.queue = new QueueManager();
	}

	async open(options?: WabiDBOptions): Promise<void> {
		if (this.opened) return;
		initScopeRegistry();
		this.opened = true;
		void this.queue.forgetSynced().catch((error) => console.warn('[queue] Could not clear what was sent', error));
	}

	async close(): Promise<void> {
		this.opened = false;
		await this.queue.prune();
	}

	registerScope(scope: OfflineScopeDescriptor): void {
		registerScope(scope);
	}

	enableScope(scopeId: string, options?: { force?: boolean }): Promise<void> {
		enableScope(scopeId, options);
		return Promise.resolve();
	}

	disableScope(scopeId: string): Promise<void> {
		disableScope(scopeId);
		return Promise.resolve();
	}

	listScopes(): ScopeStatus[] {
		return listScopes();
	}

	async put(_scopeId: string, _key: string, _value: unknown): Promise<void> {
	}

	async get(_scopeId: string, _key: string): Promise<unknown> {
		return undefined;
	}

	async delete(_scopeId: string, _key: string): Promise<void> {
	}

	async query(_scopeId: string, _query: Query): Promise<unknown[]> {
		return [];
	}

	async enqueue(action: Omit<QueuedAction, 'id' | 'status' | 'createdAt'>, group?: string): Promise<string> {
		return this.queue.enqueue(action as any, group);
	}

	async listQueue(filter?: QueueFilter): Promise<QueuedAction[]> {
		return this.queue.listQueue(filter);
	}

	async markSynced(actionId: string): Promise<void> {
		return this.queue.markSynced(actionId);
	}

	async markFailed(actionId: string, error: string, retryable = true, reason?: string): Promise<void> {
		return this.queue.markFailed(actionId, error, retryable, reason);
	}

	async claimMessage(actionId: string, sentTo?: string, kept?: boolean): Promise<boolean> { return this.queue.claimMessage(actionId, sentTo, kept); }
	async claimRepeat(actionId: string, seen?: number): Promise<boolean> { return this.queue.claimRepeat(actionId, seen); }
	async releaseMessage(actionId: string): Promise<void> { return this.queue.releaseMessage(actionId); }
	async claimAnew(actionId: string): Promise<boolean> { return this.queue.claimAnew(actionId); }
	async releaseAnew(actionId: string): Promise<void> { return this.queue.releaseAnew(actionId); }
	isElsewhere(action: QueuedAction, within?: number): boolean { return this.queue.isElsewhere(action, within); }
	diskIsBehind(clientMessageId: string): boolean { return this.queue.diskIsBehind(clientMessageId); }
	async noteAttempt(payload: MessagePayload, sentTo: string | undefined, kept: boolean, group?: string, live?: boolean): Promise<void> { return this.queue.noteAttempt(payload, sentTo, kept, group, live); }
	async noteSentTo(clientMessageId: string, sentTo: string): Promise<void> { return this.queue.noteSentTo(clientMessageId, sentTo); }
	async signedOut(server: string, realm?: string | null): Promise<void> { return this.queue.signedOut(server, realm); }
	async keepEdit(payload: EditPayload, was: string[] | undefined, attempted: boolean, group?: string, unwritten?: QueuedAction['unwritten']): Promise<void> { return this.queue.keepEdit(payload, was, attempted, group, unwritten); }
	async settleEdit(payload: EditPayload, refused?: { error: string; reason?: string }): Promise<QueuedAction | null> { return this.queue.settleEdit(payload, refused); }
	async keepDelete(payload: DeletePayload, attempted: boolean): Promise<void> { return this.queue.keepDelete(payload, attempted); }
	async settleDelete(messageId: string): Promise<boolean> { return this.queue.settleDelete(messageId); }
	async takeMessage(channelId: string, clientMessageId: string, options?: { onlyWaiting?: boolean }): Promise<QueuedAction | null> {
		return this.queue.takeMessage(channelId, clientMessageId, options);
	}
	async putBack(action: QueuedAction): Promise<void> { return this.queue.putBack(action); }
	onChange(listener: QueueChange): () => void { return this.queue.onChange(listener); }

	async settleMessageReceipt(channelId: string, clientMessageId: string, realm: string | null, result: MessageSettlement): Promise<QueuedAction['deliveryOutcome'] | null> {
		return this.queue.settleMessageReceipt(channelId, clientMessageId, realm, result);
	}

	async retryFailed(): Promise<void> {
		return this.queue.retryFailed();
	}

	async getUsage(): Promise<StorageReport> {
		const scopes = listScopes();
		return {
			scopes: scopes.map(s => ({ scopeId: s.scopeId, sizeBytes: 0, itemCount: 0 })),
			totalBytes: 0,
		};
	}

	async estimateDownload(_scopeId: string, _items: string[]): Promise<number> {
		return 0;
	}

	async clearScope(scopeId: string): Promise<void> {
		await this.queue.clearScope(scopeId);
	}
}

export async function openWabiDB(options?: WabiDBOptions): Promise<WabiDB> {
	if (!instance) {
		instance = new WabiDBImpl();
	}
	await instance.open(options);
	return instance;
}

export function getWabiDB(): WabiDBImpl | null {
	return instance;
}
