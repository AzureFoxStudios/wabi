import type { Accepted, DeletePayload, EditPayload, MessagePayload, QueueChange, QueuedAction, QueueFilter } from '../types';
import { QueueDB } from './db';
import { groupMembership } from '$lib/groupAccess';
import { getServerUrl } from '$lib/serverUrl';
import { GROUP_QUEUE_ACTIONS, CALL_QUEUE_ACTIONS, ADMIN_ROLE_QUEUE_ACTIONS, ADMIN_ROLE_QUEUE_ERROR, BAN_QUEUE_ERROR, CHANNEL_CLEAR_QUEUE_ERROR, KEPT_DELETE, MESSAGE_QUEUE_ACTIONS, MESSAGE_QUEUE_OWNERSHIP_ERROR, belongsToAnAccount, isKeptDelete } from './groupPolicy';
import { PATIENT_RECEIPT_MS, UNCONFIRMED_MESSAGE, type MessageSettlement } from '$lib/messageDelivery';

const MAX_QUEUE_SIZE = 10000;
const MAX_FAILED_AGE_MS = 24 * 60 * 60 * 1000;

type NewAction = Omit<QueuedAction, 'id' | 'status' | 'createdAt'>;
/** What the other tabs hear beside the fact that something changed: it left over the line of this one, or the server has it. */
type News = { left?: string; accepted?: Accepted } | null;

const isWaiting = (action: QueuedAction): boolean => action.status === 'pending' && action.attemptedAt === undefined;
/** For so long a window has it to itself when it sends it anew: on a bad line that takes a while. After that it may have been closed in the middle of it. */
const ANEW_MS = 2 * 60_000;
const goesAnew = ({ anewAt }: QueuedAction): boolean => anewAt !== undefined && Math.abs(Date.now() - anewAt) < ANEW_MS;

/** What waits for an answer goes by a name of its own, so that its row, its entry and the server's answer find each
 * other. A message has one edit at most: a newer one takes the place of the last. */
function nameOf({ type, payload }: NewAction): string | undefined {
	if (MESSAGE_QUEUE_ACTIONS.has(type)) return (payload as MessagePayload).clientMessageId;
	const realm = groupMembership.realm();
	if (type === 'edit-message') return `edit:${realm}:${(payload as EditPayload).messageId}`;
	if (type === 'delete-dm' && realm) return `delete-dm:${realm}:${(payload as { channelId: string }).channelId}`;
	return type === 'delete-message' && realm ? `${KEPT_DELETE}${realm}:${(payload as DeletePayload).messageId}` : undefined;
}

export class QueueManager {
	private db: QueueDB;
	private listeners = new Set<QueueChange>();
	private otherTabs: BroadcastChannel | null = null;
	/** What left over the line of another tab. That one waits for the answer. */
	private elsewhere = new Set<string>();
	/** What is done with each entry right now: its answer can be faster than the disk, and it can be on its way from memory to there. */
	private atWork = new Map<string, Promise<void>>();
	/** What must not be written down, by its key. It goes with this page, and no other tab knows of it. */
	private unwritten = new Map<string, QueuedAction>();
	/** What of `unwritten` lies on the disk as it was before, because there was no room for the change. */
	private beneath = new Set<string>();

	constructor() {
		this.db = new QueueDB();
	}

	/** Hear about every change of the queue. `here`: this tab made it. `accepted`: another one heard that the server has a message. */
	onChange(listener: QueueChange): () => void {
		if (!this.otherTabs && typeof BroadcastChannel !== 'undefined') {
			this.otherTabs = new BroadcastChannel('wabi-queue');
			this.otherTabs.onmessage = ({ data }: MessageEvent<News>) => {
				if (data?.left) this.elsewhere.add(data.left);
				this.tell(false, data?.accepted);
			};
			(this.otherTabs as { unref?: () => void }).unref?.();
		}
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}
	private tell(here: boolean, accepted?: Accepted): void { for (const listener of this.listeners) listener(here, accepted); }
	private changed(news: News = null): void {
		if (news?.left) this.elsewhere.delete(news.left);
		this.tell(true);
		this.otherTabs?.postMessage(news);
	}
	/** Another tab sent it and may still hear the answer. After that time nobody does (messageDelivery.ts). `within`: it did so in the last moments. */
	isElsewhere({ id, again, attemptedAt = 0 }: QueuedAction, within = PATIENT_RECEIPT_MS): boolean {
		return this.elsewhere.has(id) && Date.now() - (again ?? attemptedAt) < within;
	}

	/** `group`: the membership number it was written for, where that was taken down before now. */
	async enqueue(action: NewAction, group?: string): Promise<string> {
		if (action.type === 'ban-user') throw new Error(BAN_QUEUE_ERROR);
		if (action.type === 'clear-channel-messages') throw new Error(CHANNEL_CLEAR_QUEUE_ERROR);
		if (GROUP_QUEUE_ACTIONS.has(action.type)) throw new Error('Group membership changes require a live server confirmation');
		if (CALL_QUEUE_ACTIONS.has(action.type)) throw new Error('Voice actions belong to the current call, not the offline queue');
		if (ADMIN_ROLE_QUEUE_ACTIONS.has(action.type)) throw new Error(ADMIN_ROLE_QUEUE_ERROR);
		if (belongsToAnAccount(action.type) && !groupMembership.realm()) throw new Error(MESSAGE_QUEUE_OWNERSHIP_ERROR);
		const id = nameOf(action) || crypto.randomUUID();
		const record = this._serialize(this.owned(action, group), id);

		if (await this.db.getSize() >= MAX_QUEUE_SIZE) {
			await this.db.prune();
			await this.db.trimToSize(MAX_QUEUE_SIZE - 1);
			if (await this.db.getSize() >= MAX_QUEUE_SIZE) throw new Error('This device holds too much that has not been sent');
		}

		await this.put(record);
		this.changed();
		return id;
	}

	/** Whose it is, captured BEFORE any IndexedDB await. A later re-add is not permission
	 * to replay something composed in the previous membership lifecycle. */
	private owned(action: NewAction, group?: string): NewAction {
		const realm = groupMembership.realm();
		const channelId = (action.payload as { channelId?: unknown } | null)?.channelId;
		const revision = typeof channelId === 'string' && groupMembership.tracks(channelId)
			? groupMembership.revision(channelId) : undefined;
		if (revision === null) throw new Error('You no longer have access to this group');
		return { ...action, server: getServerUrl(), authority: realm ? { realm, membershipRevision: revision && (group ?? revision) } : undefined };
	}

	/** One thing after the other for each entry. */
	private inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
		const done = (this.atWork.get(key) ?? Promise.resolve()).then(work);
		const over = done.then(() => {}, () => {});
		this.atWork.set(key, over);
		void over.then(() => { if (this.atWork.get(key) === over) this.atWork.delete(key); });
		return done;
	}
	/** On the disk, or in the memory of this page alone: also where the disk has no room, when it `leaves` right now. */
	private put(record: QueuedAction, leaves = false): Promise<void> {
		const key = `${record.scopeId}:${record.id}`;
		return this.inTurn(key, async () => {
			if (!record.unwritten) {
				try {
					await this.db.put(key, record);
					this.forget(key);
					return;
				} catch (error) {
					if (!leaves) throw error;
					console.warn('[queue] Could not write down what leaves', error);
				}
			}
			this.unwritten.set(key, record.unwritten ? record : { ...record, unwritten: 'on its way' });
			// The edit before this one can lie on the disk. It must not go out over this one after the page is loaded again.
			if (record.type === 'edit-message') await this.db.delete(key);
		});
	}
	private update(key: string, how: (current: QueuedAction) => QueuedAction | null): Promise<boolean> {
		return this.inTurn(key, () => this.change(key, how));
	}
	private async change(key: string, how: (current: QueuedAction) => QueuedAction | null): Promise<boolean> {
		const held = this.unwritten.get(key);
		if (!held) return this.db.updateAction(key, how);
		const next = how(held);
		if (!next) return false;
		this.unwritten.set(key, next);
		// It waits, or the server refused it. So it was not said there, and is kept like anything else that waits for its room.
		if (next.unwritten === 'on its way' && (next.status === 'failed' ? next.deliveryOutcome === 'rejected' : next.attemptedAt === undefined)) {
			try {
				await this.db.put(key, { ...next, unwritten: undefined });
				this.forget(key);
			} catch (error) { console.warn('[queue] Could not write down what was held in memory', error); }
		}
		return true;
	}
	/**
	 * A change that holds for this page also when there is no room to write it down. What lay on the disk before stays there then:
	 * after the page is loaded again nothing of the message is lost, and what goes once more goes by the same name.
	 */
	private changeHere(key: string, how: (current: QueuedAction) => QueuedAction | null): Promise<boolean> {
		return this.inTurn(key, async () => {
			try { return await this.change(key, how); }
			catch (error) {
				console.warn('[queue] Could not write down a change', error);
				const there = await this.db.get(key) as QueuedAction | undefined;
				const next = there ? how(there) : null;
				if (!next) return false;
				this.beneath.add(key);
				this.unwritten.set(key, { ...next, unwritten: 'on its way' });
				return true;
			}
		});
	}
	/** The disk has it now, or nothing of it is here any more. */
	private forget(key: string): void { this.unwritten.delete(key); this.beneath.delete(key); }
	/** There was no room to write down what became of it. After the page is loaded again, it is as it was before that. */
	diskIsBehind(clientMessageId: string): boolean { return this.beneath.has(`corechat:${clientMessageId}`); }
	private take(key: string, expected: (current: QueuedAction) => boolean): Promise<QueuedAction | null> {
		return this.inTurn(key, async () => {
			const held = this.unwritten.get(key);
			if (!held) return this.db.takeAction(key, expected);
			if (!expected(held)) return null;
			if (this.beneath.has(key)) await this.db.delete(key);
			this.forget(key);
			return held;
		});
	}

	/** A message that leaves over a live connection right now. It stays here until the server has it. `sentTo`, `kept`: see QueuedAction. `live`: nothing said in its room is ever written down. */
	async noteAttempt(payload: MessagePayload, sentTo: string | undefined, kept: boolean, group?: string, live = false): Promise<void> {
		await this.note({ scopeId: 'corechat', type: 'send-message', payload, sentTo, ...(kept ? { kept } : { unwritten: live ? 'ever' : 'on its way' }) }, group);
	}
	/** One that left before the server had said what it can do. */
	async noteSentTo(clientMessageId: string, sentTo: string): Promise<void> {
		await this.atWork.get(`corechat:${clientMessageId}`);
		const key = await this.keyOf(clientMessageId);
		if (key && await this.update(key, current => current.attemptedAt === undefined || current.sentTo ? null : { ...current, sentTo })) this.changed();
	}
	private async note(action: NewAction, group?: string): Promise<void> {
		const owned = this.owned({ ...action, attemptedAt: Date.now() }, group);
		const id = nameOf(action);
		if (!owned.authority || !id) return;
		await this.put(this._serialize(owned, id), true);
		this.changed({ left: id });
	}

	/** An edit, until the server has it. `attempted`: it leaves over a live connection right now. `unwritten`: see QueuedAction. */
	async keepEdit(payload: EditPayload, was: string[] | undefined, attempted: boolean, group?: string, unwritten?: QueuedAction['unwritten']): Promise<void> {
		const action: NewAction = { scopeId: 'corechat', type: 'edit-message', payload, was, unwritten };
		await (attempted ? this.note(action, group) : this.enqueue(action, group));
	}

	/** The server has an edit, or its writer gave it up: that gives it back. `refused`: it stays, with the reason. Only the one with these words. */
	async settleEdit(payload: EditPayload, refused?: { error: string; reason?: string }): Promise<QueuedAction | null> {
		const realm = groupMembership.realm();
		const matches = (item: QueuedAction) => {
			const { messageId, newText } = (item.payload ?? {}) as Partial<EditPayload>;
			return item.type === 'edit-message' && item.authority?.realm === realm && messageId === payload.messageId && newText === payload.newText;
		};
		if (!realm) return null;
		await this.atWork.get(`corechat:${nameOf({ scopeId: 'corechat', type: 'edit-message', payload })}`);
		let settled = false;
		let taken: QueuedAction | null = null;
		for (const item of await this.listQueue()) {
			if (!matches(item)) continue;
			const key = `${item.scopeId}:${item.id}`;
			if (refused) settled = await this.update(key, current => matches(current) ? { ...current, ...refused, status: 'failed', deliveryOutcome: 'rejected', retryable: false } : null) || settled;
			else taken = await this.take(key, matches) ?? taken;
		}
		if (settled || taken) this.changed();
		return taken;
	}

	/** Somebody took a message away. Of that only its id is kept here, until the server has answered. `attempted`: it leaves over a live connection right now. */
	async keepDelete(payload: DeletePayload, attempted: boolean): Promise<void> {
		const action: NewAction = { scopeId: 'corechat', type: 'delete-message', payload };
		await (attempted ? this.note(action) : this.enqueue(action));
	}
	/** The server has answered: the message is gone, or it stays. False when nothing of it was here any more. */
	async settleDelete(messageId: string): Promise<boolean> {
		const name = nameOf({ scopeId: 'corechat', type: 'delete-message', payload: { messageId } });
		if (!name) return false;
		const taken = await this.take(`corechat:${name}`, isKeptDelete) !== null;
		if (taken) this.changed();
		return taken;
	}

	async listQueue(filter?: QueueFilter): Promise<QueuedAction[]> {
		const written = await this.db.getAll();
		// One that is just being written down is in both places.
		const all = [...written.filter((item) => !this.unwritten.has((item as { key?: string } | null)?.key ?? '')), ...this.unwritten.values()];
		let results = all.filter((item): item is QueuedAction =>
			this._isQueuedAction(item),
		);
		if (filter?.scopeId) results = results.filter(a => a.scopeId === filter.scopeId);
		if (filter?.status) results = results.filter(a => a.status === filter.status);
		if (filter?.limit) results = results.slice(-filter.limit);
		return results;
	}

	private async keyOf(actionId: string): Promise<string | null> {
		const item = (await this.listQueue()).find((action) => action.id === actionId);
		return item ? `${item.scopeId}:${item.id}` : null;
	}

	/** It has left for the server, or the server has it: nothing of it stays on this device. */
	async markSynced(actionId: string): Promise<void> {
		const key = await this.keyOf(actionId);
		if (key && await this.take(key, () => true)) this.changed();
	}

	async markFailed(actionId: string, error: string, retryable = true, reason?: string): Promise<void> {
		const key = await this.keyOf(actionId);
		if (!key) return;
		await this.update(key, current => current.status === 'synced' ? null :
			({ ...current, status: 'failed', error, retryable, reason }));
		this.changed();
	}

	async claimMessage(actionId: string, sentTo?: string, kept?: boolean): Promise<boolean> {
		const key = await this.keyOf(actionId);
		if (key === null) return false;
		const claim = (current: QueuedAction): QueuedAction | null => isWaiting(current) ? { ...current, attemptedAt: Date.now(), sentTo, kept } : null;
		// The server posts it only once, also when the page is loaded again and it goes from the disk a second time.
		const claimed = sentTo && kept ? await this.changeHere(key, claim) : await this.inTurn(key, async () => {
			try { return await this.change(key, claim); }
			catch (error) {
				// There is no space left to write that down. To take it off the disk needs none: then this page alone knows of it, and it can leave.
				console.warn('[queue] Could not write down that a message leaves', error);
				const taken = await this.db.takeAction(key, isWaiting);
				if (taken) this.unwritten.set(key, { ...claim(taken)!, unwritten: 'on its way' });
				return taken !== null;
			}
		});
		if (claimed) this.changed({ left: actionId });
		// Another tab was faster. Its news of that can come a moment later.
		else this.elsewhere.add(actionId);
		return claimed;
	}

	/**
	 * It goes once more. Not when the server refused it meanwhile, or has it, as another tab heard, and not when another tab was faster:
	 * then it went again since `seen`. That it cannot be written down stops nothing: the server posts it only once.
	 */
	async claimRepeat(actionId: string, seen?: number): Promise<boolean> {
		const key = await this.keyOf(actionId);
		const claimed = key !== null && await this.update(key, current => current.status === 'pending' && current.sentTo && current.again === seen ? { ...current, again: Date.now() } : null)
			.catch((error) => { console.warn('[queue] Could not write down that a message goes once more', error); return true; });
		if (claimed) this.changed({ left: actionId });
		// As in `claimMessage`.
		else this.elsewhere.add(actionId);
		return claimed;
	}

	/** The line was gone between the claim and the sending, or the server refused it for something that is put right by now. Nothing of it is there, so it waits again. */
	async releaseMessage(actionId: string): Promise<void> {
		const key = await this.keyOf(actionId);
		if (key && await this.update(key, current => current.status !== 'pending' && (current.deliveryOutcome !== 'rejected' || goesAnew(current)) ? null : {
			...current, status: 'pending', attemptedAt: undefined, sentTo: undefined, kept: undefined, again: undefined,
			error: undefined, reason: undefined, deliveryOutcome: undefined, retryable: undefined
		})) this.changed();
	}

	/** It is sent anew, as a new message. One window does that: two would be two messages. False when another one is at it, or has done it, and when it waits to go by itself. */
	async claimAnew(actionId: string): Promise<boolean> {
		const key = await this.keyOf(actionId);
		return key !== null && this.changeHere(key, current => isWaiting(current) || goesAnew(current) ? null : { ...current, anewAt: Date.now() });
	}
	/** It was not sent anew after all. */
	async releaseAnew(actionId: string): Promise<void> {
		const key = await this.keyOf(actionId);
		if (key && await this.update(key, current => ({ ...current, anewAt: undefined }))) this.changed();
	}

	/** Its writer takes it back. `onlyWaiting`: not when it may be on its way already. */
	async takeMessage(channelId: string, clientMessageId: string, { onlyWaiting = false } = {}): Promise<QueuedAction | null> {
		const realm = groupMembership.realm();
		// The try that replaces this one is written down first.
		await Promise.all(this.atWork.values());
		for (const item of await this.listQueue()) {
			const payload = item.payload as Partial<MessagePayload> | null;
			if (!MESSAGE_QUEUE_ACTIONS.has(item.type) || !realm || item.authority?.realm !== realm ||
				payload?.channelId !== channelId || payload.clientMessageId !== clientMessageId) continue;
			const taken = await this.take(`${item.scopeId}:${item.id}`, current => !onlyWaiting || isWaiting(current));
			if (taken) this.changed();
			return taken;
		}
		return null;
	}

	/** One that was taken out goes back as it was. */
	async putBack(action: QueuedAction): Promise<void> {
		await this.put(action);
		this.changed();
	}

	/**
	 * Whoever signs out takes nothing along: what was on its way does not go again by itself at the next sign-in, and nothing
	 * said in a live room is left. `realm`: whose page this was. Somebody else can be signed in there in another tab.
	 */
	async signedOut(server: string, realm?: string | null): Promise<void> {
		const serverOf = (owner: string) => JSON.parse(owner)[0];
		await Promise.all(this.atWork.values());
		for (const item of await this.listQueue()) {
			const owner = item.authority?.realm;
			if (!owner || serverOf(owner) !== server || (realm && serverOf(realm) === server && owner !== realm)) continue;
			const key = `${item.scopeId}:${item.id}`;
			// What lies on the disk beneath a change that found no room there is what stays of it.
			if (this.beneath.has(key)) this.forget(key);
			try {
				if (this.unwritten.has(key)) await this.take(key, current => current.unwritten !== undefined);
				else if (item.sentTo) await this.update(key, current => ({ ...current, sentTo: undefined }));
			} catch (error) { console.warn('[queue] Could not write down that somebody signed out', error); }
		}
		this.changed();
	}

	/** What an earlier Wabi kept here for a month after the server had it. */
	async forgetSynced(): Promise<void> {
		for (const item of await this.listQueue({ status: 'synced' })) await this.db.delete(`${item.scopeId}:${item.id}`);
	}

	/** What became of a message that was sent. Returns how it stands here now; null when nothing of it is here. */
	async settleMessageReceipt(channelId: string, clientMessageId: string, realm: string | null, result: MessageSettlement): Promise<QueuedAction['deliveryOutcome'] | null> {
		// A bare client ID must not settle another account/channel's queue, or an
		// offline intent which has never been submitted. Capture realm at receipt.
		if (!realm) return null;
		const matches = (item: QueuedAction) => {
			const payload = item.payload as { channelId?: string; clientMessageId?: string } | null;
			return (item.type === 'send-message' || item.type === 'message') && item.authority?.realm === realm &&
				payload?.channelId === channelId && payload.clientMessageId === clientMessageId && item.attemptedAt !== undefined;
		};
		await this.atWork.get(`corechat:${clientMessageId}`);
		let settled = false;
		let stands = null as QueuedAction['deliveryOutcome'] | null;
		for (const item of await this.listQueue()) {
			if (!matches(item)) continue;
			const key = `${item.scopeId}:${item.id}`;
			// The server has it. Gone from here, no later word about it can bring it back.
			if (result.status === 'synced') { settled = Boolean(await this.take(key, matches)) || settled; continue; }
			settled = await this.changeHere(key, current => {
				if (!matches(current) || current.status === 'synced') return null;
				const next = this.refused(current, result);
				stands = (next ?? current).deliveryOutcome ?? 'rejected';
				return next;
			}) || settled;
		}
		if (settled) this.changed(result.status === 'synced' && result.as ? { accepted: { realm, channelId, clientMessageId, ...result.as } } : null);
		return stands;
	}
	/** Null when that says nothing new. A refusal is stronger than doubt, never the other way round. */
	private refused(current: QueuedAction, { outcome, error, reason }: Extract<MessageSettlement, { status: 'failed' }>): QueuedAction | null {
		// It went once more from another tab: that one may be there, whatever the server says about the first.
		if (outcome === 'rejected' && current.again !== undefined) { outcome = 'unknown'; error = UNCONFIRMED_MESSAGE; reason = 'unconfirmed'; }
		const news = current.status === 'pending' || (outcome === 'rejected' && (current.deliveryOutcome === 'unknown' ||
			(current.deliveryOutcome === 'rejected' && current.reason !== reason)));
		return news ? { ...current, status: 'failed', error, reason, deliveryOutcome: outcome, retryable: false } : null;
	}

	async retryFailed(): Promise<void> {
		const all = await this.db.getAll();
		const now = Date.now();

		for (const item of all) {
			if (!this._isQueuedAction(item)) continue;
			if (item.status === 'failed' && (item.type === 'ban-user' || item.type === 'clear-channel-messages')) {
				await this.db.updateAction(`${item.scopeId}:${item.id}`, current => current.status !== 'failed' ? null :
					({ ...current, error: current.type === 'ban-user' ? BAN_QUEUE_ERROR : CHANNEL_CLEAR_QUEUE_ERROR, retryable: false }));
				continue;
			}
			if (item.status === 'failed' && item.retryable !== false) {
				const age = now - (item.retriedAt ?? item.createdAt);
				if (age > MAX_FAILED_AGE_MS) continue;

				const key = `${item.scopeId}:${item.id}`;
				await this.db.updateAction(key, current => current.status !== 'failed' || current.retryable === false || current.attemptedAt !== undefined ? null :
					({ ...current, status: 'pending', retriedAt: now, error: undefined }));
			}
		}
	}

	async clearScope(scopeId: string): Promise<void> {
		for (const item of await this.listQueue({ scopeId })) {
			const key = `${item.scopeId}:${item.id}`;
			await this.inTurn(key, async () => { this.forget(key); await this.db.delete(key); });
		}
		this.changed();
	}

	async prune(): Promise<number> {
		return this.db.prune();
	}

	private _serialize(action: NewAction, id: string): QueuedAction {
		const payload = this._safeSerialize(action.payload);
		return {
			...action,
			id,
			status: 'pending',
			payload,
			createdAt: Date.now(),
			key: `${action.scopeId}:${id}`,
		} as QueuedAction;
	}

	private _safeSerialize(value: unknown): unknown {
		if (value === null || value === undefined) return value;
		const type = typeof value;
		if (type === 'string' || type === 'number' || type === 'boolean') return value;
		if (Array.isArray(value)) return value.map(item => this._safeSerialize(item));
		if (type === 'object') {
			try {
				JSON.stringify(value);
				return value;
			} catch {
				return { __unsafe: true, hint: 'non-serializable' };
			}
		}
		return { __unsafe: true, hint: `unsupported type: ${type}` };
	}

	private _isQueuedAction(item: unknown): item is QueuedAction {
		return (
			typeof item === 'object' &&
			item !== null &&
			'id' in item &&
			typeof (item as QueuedAction).id === 'string' &&
			'type' in item &&
			'scopeId' in item &&
			'status' in item
		);
	}
}
